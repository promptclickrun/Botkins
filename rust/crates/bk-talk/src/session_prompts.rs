//! What a session was told when it began, kept so the start of every request stays the same. Follows
//! desktop/session-prompts.mjs.
//!
//! A model's prompt cache holds the start of a request: its tools, then its system prompt, then the
//! conversation. A request that changes any of it pays for the whole of it again. So a session's system
//! prompt and tool list are fixed when it begins, and stay byte for byte the same on every turn of it,
//! including after Botkins or the harness restarts:
//!   - The parts of a bot's instructions that change while it works (its memory, the project, the
//!     space, its team) are taken as they were. When one changes, the turn's own message tells the
//!     model what changed ([`context_note`]), once; the system prompt stays as it was.
//!   - The tools are those the session began with, in a fixed order (by name). A tool that isn't there
//!     for a turn stays listed and says why when it is called. A tool that first appears later is
//!     added, which changes the list once ([`stable_tools`]).
//!   - Each MCP server Botkins runs stays on the side it began on.
//!
//! A new session starts afresh: a new chat, a restart of its session, a compaction, another model, or
//! a change to the bot's own instructions or profile.

use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
    thread::sleep,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use bk_base::{Json, Map, Value, js};
use sha2::{Digest, Sha256};

use crate::util::{Fields, compare_units};

/// The parts of a bot's instructions that change while a session lasts, as a context note names them.
pub const LIVE_PARTS: [(&str, &str); 14] = [
    ("asking", "When to ask the person"),
    ("project", "Project"),
    ("space", "Space"),
    ("team", "Your team"),
    ("subagents", "Subagents"),
    ("wiki", "Wiki"),
    ("notes", "Working notes"),
    ("repairs", "Open repairs"),
    ("tools", "Your notes on this computer"),
    ("preferences", "Proactive preferences"),
    ("people", "People in their life"),
    ("domains", "What you know by topic"),
    ("synthesis", "How to work with this person"),
    ("memory", "Your memory"),
];

/// The start of a note that tells a session what changed in its live parts.
pub const NOTE_HEAD: &str = "[Botkins: context updated since this session began]";
/// UTF-8 byte cap per non-profile delta in one context note.
pub const CONTEXT_NOTE_PART_MAX_BYTES: usize = 2048;

/// One part's changes as text, cut to `max_bytes` (UTF-8) with a line that says how many were left out.
fn format_capped_part(label: &str, added: &[String], removed: &[String], max_bytes: Option<usize>) -> String {
    let mut full_blocks = Vec::new();
    if !added.is_empty() {
        full_blocks.push(format!("{label}, now also:\n{}", added.iter().map(|line| format!("+ {line}")).collect::<Vec<_>>().join("\n")));
    }
    if !removed.is_empty() {
        full_blocks.push(format!("{label}, no longer:\n{}", removed.iter().map(|line| format!("- {line}")).collect::<Vec<_>>().join("\n")));
    }
    let full_text = full_blocks.join("\n");
    let Some(max_bytes) = max_bytes else { return full_text };
    if full_text.len() <= max_bytes {
        return full_text;
    }

    let total = added.len() + removed.len();
    let trailer = |omitted: usize| format!("+ {omitted} more changes to {label}; search memory for the rest");
    let fits = |body: &str, kept: usize| {
        let omitted = total - kept;
        let text = if omitted > 0 { if body.is_empty() { trailer(omitted) } else { format!("{body}\n{}", trailer(omitted)) } } else { body.to_owned() };
        text.len() <= max_bytes
    };

    let (mut body, mut kept, mut stopped) = (String::new(), 0, false);
    if !added.is_empty() {
        let header = format!("{label}, now also:");
        let mut started = false;
        for line in added {
            let next = if started { format!("{body}\n+ {line}") } else { format!("{header}\n+ {line}") };
            if !fits(&next, kept + 1) {
                stopped = true;
                break;
            }
            body = next;
            started = true;
            kept += 1;
        }
    }
    if !stopped && !removed.is_empty() {
        let header = format!("{label}, no longer:");
        let mut started = false;
        for line in removed {
            let prefix = if started {
                body.clone()
            } else if body.is_empty() {
                header.clone()
            } else {
                format!("{body}\n{header}")
            };
            let next = format!("{prefix}\n- {line}");
            if !fits(&next, kept + 1) {
                break;
            }
            body = next;
            started = true;
            kept += 1;
        }
    }
    let omitted = total - kept;
    if omitted == 0 {
        body
    } else if body.is_empty() {
        trailer(omitted)
    } else {
        format!("{body}\n{}", trailer(omitted))
    }
}

fn lines_of(text: &Value) -> Vec<String> {
    let text = if text.is_null() { String::new() } else { js::string(text) };
    text.split('\n').map(|line| js::trim(line).to_owned()).filter(|line| !line.is_empty()).collect()
}

/// What changed between two texts, line by line.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Delta {
    /// The tools that are new.
    pub added: Vec<String>,
    /// The tools that are gone.
    pub removed: Vec<String>,
}

/// Lines of `after` that `before` doesn't have, and lines of `before` that `after` doesn't, each kept in
/// order. Repeated lines count.
pub fn line_delta(before: &Value, after: &Value) -> Delta {
    let (left, right) = (lines_of(before), lines_of(after));
    let take = |lines: &[String], other: &[String]| {
        let mut spare: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        for line in other {
            *spare.entry(line).or_default() += 1;
        }
        lines
            .iter()
            .filter(|line| match spare.get_mut(line.as_str()) {
                Some(n) if *n > 0 => {
                    *n -= 1;
                    false
                }
                _ => true,
            })
            .cloned()
            .collect::<Vec<_>>()
    };
    Delta { added: take(&right, &left), removed: take(&left, &right) }
}

/// The note that tells a session what changed in the live parts since it was last told, or "" when
/// nothing did. `told` is what the session knows (its system prompt, then each note it was given); `now`
/// is the parts as they are.
pub fn context_note(told: &Value, now: &Value) -> String {
    let empty = Value::String(String::new());
    let mut sections = Vec::new();
    for (part, label) in LIVE_PARTS {
        let (before, after) = (told.at(part), now.at(part));
        let (shown_before, shown_after) = (if before.is_null() { &empty } else { before }, if after.is_null() { &empty } else { after });
        if shown_before == shown_after {
            continue;
        }
        let Delta { added, removed } = line_delta(before, after);
        if added.is_empty() && removed.is_empty() {
            continue;
        }
        let section =
            format_capped_part(label, &added, &removed, if part == "tools" || part == "preferences" { None } else { Some(CONTEXT_NOTE_PART_MAX_BYTES) });
        if !section.is_empty() {
            sections.push(section);
        }
    }
    if sections.is_empty() {
        String::new()
    } else {
        format!("{NOTE_HEAD} These replace what your instructions said above where they differ.\n{}", sections.join("\n"))
    }
}

/// The start of the line that tells a session which of its tools came and went ([`tool_changes`]).
pub const TOOLS_HEAD: &str = "[Botkins: your tools changed]";
/// Tool names in one line of that note.
const NAMED: usize = 40;

/// What a session was last told about tools.
#[derive(Clone, Debug, Default)]
pub struct ToolsTold {
    /// New names it was not told yet (a turn that was stopped before its message was sent).
    pub untold: Vec<String>,
    /// The missing ones last told.
    pub missing: Vec<String>,
}

/// What else decides how new tools are told.
#[derive(Clone, Debug, Default)]
pub struct ToolsLoading {
    /// The names this turn has on demand only, not in the session's list: one new to the session is told
    /// with the tool that finds it.
    pub on_demand: Vec<String>,
    /// The names the session had before this turn, listed or on demand; none for a record from before,
    /// which counts its listed names.
    pub seen: Option<Vec<String>>,
}

/// What a turn tells its session about its tools.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ToolChanges {
    /// The text to tell the model.
    pub note: String,
    /// The names told now, to keep as untold until the message is answered.
    pub added: Vec<String>,
    /// The ones to keep as told then (none when nothing was said of them).
    pub missing: Option<Vec<String>>,
    /// The untold names this turn hasn't, kept for one that has them.
    pub later: Vec<String>,
}

fn unique(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    names.into_iter().filter(|name| seen.insert(name.clone())).collect()
}

fn sorted(mut names: Vec<String>) -> Vec<String> {
    names.sort_by(|a, b| compare_units(a, b));
    names
}

/// What a turn tells its session about its tools, with its message. A session's tool list stays as it
/// began ([`stable_tools`]): a tool that is new is added without a word, and one the turn hasn't stays
/// listed and only says so when it is called. So the model is told here, by name.
///   - A tool the session lists for the first time is told once ("Now yours to use").
///   - The tools a turn hasn't are told when they are not the ones last told ("Not in this turn").
///
/// `known` is the names the session listed before this turn (none for a session that begins: its tool
/// list says it all) and `current` the names this turn has.
pub fn tool_changes(known: &[String], current: &[String], told: &ToolsTold, loading: &ToolsLoading) -> ToolChanges {
    if known.is_empty() {
        return ToolChanges::default();
    }
    let before: HashSet<&String> = loading.seen.as_ref().map_or_else(|| known.iter().collect(), |seen| seen.iter().collect());
    let now = unique(current.iter().chain(&loading.on_demand).cloned());
    let in_now = |name: &String| now.contains(name);
    let fresh = now.iter().filter(|name| !before.contains(name)).cloned();
    let pending = unique(told.untold.iter().cloned().chain(fresh));
    let added = sorted(pending.iter().filter(|name| in_now(name)).cloned().collect());
    let later = sorted(pending.iter().filter(|name| !in_now(name)).cloned().collect());
    let listed: Vec<String> = added.iter().filter(|name| !loading.on_demand.contains(name)).cloned().collect();
    let found: Vec<String> = added.iter().filter(|name| loading.on_demand.contains(name)).cloned().collect();
    let gone = sorted(unique(known.iter().cloned()).into_iter().filter(|name| !in_now(name)).collect());
    let said = !gone.is_empty() && (gone.len() != told.missing.len() || gone.iter().zip(&told.missing).any(|(name, lacking)| name != lacking));
    let names = |list: &[String]| {
        format!(
            "{}{}",
            list.iter().take(NAMED).cloned().collect::<Vec<_>>().join(", "),
            if list.len() > NAMED { format!(" and {} more", list.len() - NAMED) } else { String::new() }
        )
    };
    let note = if !added.is_empty() || said {
        let mut note = TOOLS_HEAD.to_owned();
        if !listed.is_empty() {
            note += &format!("\nNow yours to use: {}.", names(&listed));
        }
        if !found.is_empty() {
            note += &format!("\nNow yours to use, on demand (find them with tool_search): {}.", names(&found));
        }
        if said {
            note += &format!("\nNot in this turn (still listed, but they answer that they aren't available): {}.", names(&gone));
        }
        note
    } else {
        String::new()
    };
    ToolChanges { note, added, missing: said.then_some(gone), later }
}

/// A digest of anything, for comparing what a session began with to what it would begin with now.
pub fn digest(value: &Value) -> String {
    Sha256::digest(js::stringify(value).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A tool as the model is told of it: what is compared and kept. Whether it asks first, and its handler,
/// are the turn's own.
fn declared(tool: &Value) -> Value {
    let mut out = Fields::new();
    for key in ["name", "description"] {
        if let Some(value) = tool.get(key) {
            out = out.put(key, value.clone());
        }
    }
    out = out.put("parameters", if tool.at("parameters").is_null() { Value::Null } else { tool.at("parameters").clone() });
    if bk_base::json::truthy(tool.at("defer")) && tool.at("defer").as_str() != Some("never") {
        out = out.put("defer", tool.at("defer").clone());
    }
    out.value()
}

/// A tool in a session's list for one turn.
#[derive(Clone, Debug, PartialEq)]
pub enum Slot {
    /// The turn has it: the place in the turn's own tools, as it is now.
    Current(usize),
    /// The turn hasn't: how it was last seen. It does nothing, and answers that it isn't available.
    Missing(Value),
}

/// A session's tools for one turn.
#[derive(Clone, Debug, PartialEq)]
pub struct StableTools {
    /// The tools, in order.
    pub tools: Vec<Slot>,
    /// Whether the list differs from the last one.
    pub changed: bool,
}

/// A session's tools for one turn: every tool the session has listed, in the order it first listed them
/// (its first list in order of name, so the order never depends on which server answered first; a tool
/// that joins later goes after them, so the cached prefix never moves). A tool the turn has is the
/// turn's own, as it is now; `known` keeps its definition, and takes a changed one (which changes the
/// list once, as a tool seen for the first time does). A tool the turn hasn't stays listed as it was
/// last seen.
pub fn stable_tools(known: &mut Vec<Value>, current: &[Value]) -> StableTools {
    let mut changed = false;
    let mut joining: Vec<Value> = Vec::new();
    for tool in current {
        let at = known.iter().position(|each| each.at("name") == tool.at("name"));
        match at {
            None => joining.push(declared(tool)),
            Some(at) if js::stringify(&known[at]) != js::stringify(&declared(tool)) => known[at] = declared(tool),
            Some(_) => continue,
        }
        changed = true;
    }
    // The tools a session already has keep their places (the cached prefix); new ones go after them, in
    // order of name. A session's first list is all new, so it is sorted.
    joining.sort_by(|a, b| match (a.text("name"), b.text("name")) {
        (Some(a), Some(b)) => compare_units(a, b),
        _ => std::cmp::Ordering::Equal,
    });
    known.extend(joining);
    let tools = known
        .iter()
        .map(|tool| match current.iter().rposition(|live| live.at("name") == tool.at("name")) {
            Some(at) => Slot::Current(at),
            None => {
                let mut out = Map::new();
                for (key, value) in tool.as_object().into_iter().flatten().filter(|(key, _)| key.as_str() != "parameters") {
                    out.insert(key.clone(), value.clone());
                }
                if !tool.at("parameters").is_null() {
                    out.insert("parameters".into(), tool.at("parameters").clone());
                }
                // The tool's own checks ran for the turns that had it. One that isn't here does nothing.
                out.insert("skipPermission".into(), true.into());
                let defer = if tool.at("defer").is_null() { Value::String("never".into()) } else { tool.at("defer").clone() };
                out.insert("defer".into(), defer);
                Slot::Missing(Value::Object(out))
            }
        })
        .collect();
    StableTools { tools, changed }
}

/// Whether a record read from its file is one (a damaged or older file isn't).
fn valid(record: &Value, key: &str) -> bool {
    record.is_object()
        && record.text("key") == Some(key)
        && record.at("basis").is_string()
        && record.at("parts").is_object()
        && record.at("told").is_object()
        && record.at("tools").is_array()
        && record.at("routes").is_object()
}

/// How many records are kept in memory; one that is let go is read again from its file.
const HELD: usize = 400;
/// A record not used for this long is removed: the model's cache of that session is long gone.
pub const RECORD_DAYS: f64 = 30.0;
/// How long a rename that fails for a moment is retried: the antivirus scanner of a computer may hold the target.
const RETRY_DELAYS_MS: [u64; 5] = [5, 10, 20, 40, 80];

/// Writes a file whole or not at all: to a temporary file next to it, flushed to the disk, then renamed over it.
fn write_atomic(file: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".{}.{}.tmp", std::process::id(), bk_base::uuid()));
    let temp = PathBuf::from(name);
    let written = (|| {
        let mut open = fs::OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
        let mut handle = open.open(&temp)?;
        handle.write_all(data)?;
        handle.sync_all()?;
        drop(handle);
        let mut attempt = 0;
        loop {
            match fs::rename(&temp, file) {
                Ok(()) => return Ok(()),
                Err(error) if attempt < RETRY_DELAYS_MS.len() && bk_base::os::held(&error) => {
                    sleep(Duration::from_millis(RETRY_DELAYS_MS[attempt]));
                    attempt += 1;
                }
                Err(error) => return Err(error),
            }
        }
    })();
    if written.is_err() {
        // The first error is the one to report.
        let _ = fs::remove_file(&temp);
    }
    written
}

/// Removes a file, and does not mind that it is not there.
fn remove_file(file: &Path) -> std::io::Result<()> {
    match fs::remove_file(file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Each session's record, kept in a file of its own in Botkins' data folder (or in memory without one,
/// and for a temporary session), so it outlives a restart of Botkins or of the harness:
///
/// `{ key, chatId, botId, basis, parts, told, tools, untold?, missing?, loading?, deferredTools?, routes, stale? }`
///
/// `chatId` and `botId` say whose session it is (for [`SessionPrompts::forget`]); `basis` is the digest
/// of what starts a new record when it changes; `parts` the live parts as the system prompt has them;
/// `told` the live parts as the session knows them now; `tools` the tools the session lists, without
/// handlers; `untold` and `missing` what [`tool_changes`] keeps; `routes` which side each MCP server is
/// on; `stale` is set after a compaction: the next turn starts a new record.
///
/// Not thread-safe by itself: the host holds it behind a lock.
#[derive(Debug)]
pub struct SessionPrompts {
    dir: Option<PathBuf>,
    /// The held records, the one used longest ago first.
    records: Vec<(String, Map)>,
    /// How often what sessions were told went out of date ([`Self::outdated`]).
    outdated: u64,
}

impl SessionPrompts {
    /// Records kept in `dir`, or in memory only without one.
    pub fn new(dir: Option<PathBuf>) -> Self {
        Self { dir, records: Vec::new(), outdated: 0 }
    }

    fn file(&self, key: &str) -> Option<PathBuf> {
        let digest = digest(&Value::String(key.to_owned()));
        self.dir.as_ref().map(|dir| dir.join(format!("{}.json", &digest[..32])))
    }

    fn held(&self, key: &str) -> Option<usize> {
        self.records.iter().position(|(held, _)| held == key)
    }

    /// The record of a session, from memory or its file; none when there isn't a good one.
    pub fn get(&mut self, key: &str) -> Option<&mut Map> {
        if let Some(at) = self.held(key) {
            // The longest unused is let go first.
            let entry = self.records.remove(at);
            self.records.push(entry);
            return self.records.last_mut().map(|(_, record)| record);
        }
        let file = self.file(key)?;
        // A damaged record only costs one turn's cache.
        let record = fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).filter(|record| valid(record, key))?;
        let Value::Object(record) = record else { return None };
        Some(self.hold(key, record))
    }

    fn hold(&mut self, key: &str, record: Map) -> &mut Map {
        if let Some(at) = self.held(key) {
            self.records.remove(at);
        }
        self.records.push((key.to_owned(), record));
        if self.records.len() > HELD {
            self.records.remove(0);
        }
        let last = self.records.len() - 1;
        &mut self.records[last].1
    }

    /// Keeps a record. `temporary`: a session that ends with its turn (a subagent, a disposable chat) is
    /// kept in memory only.
    pub fn set(&mut self, key: &str, mut record: Map, temporary: bool) -> &mut Map {
        record.insert("key".into(), key.to_owned().into());
        if temporary {
            record.insert("temporary".into(), true.into());
        }
        let held = self.hold(key, record).clone();
        self.save_record(key, &held);
        let last = self.records.len() - 1;
        &mut self.records[last].1
    }

    /// Writes the record held for the key.
    pub fn save(&self, key: &str) {
        if let Some(at) = self.held(key) {
            self.save_record(key, &self.records[at].1);
        }
    }

    /// Writes a record: the one given (a turn holds its own, even one let go from memory meanwhile).
    pub fn save_record(&self, key: &str, record: &Map) {
        let Some(file) = self.file(key) else { return };
        if record.truthy("temporary") {
            return;
        }
        let Some(dir) = &self.dir else { return };
        let written = (|| {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            builder.create(dir)?;
            write_atomic(&file, js::stringify(&Value::Object(record.clone())).as_bytes())
        })();
        if let Err(error) = written {
            tracing::error!("Session prompt: {error}");
        }
    }

    /// A turn used the record: its file's time says so, for [`SessionPrompts::sweep`].
    pub fn used(&self, key: &str) {
        let Some(file) = self.file(key) else { return };
        if self.held(key).is_some_and(|at| self.records[at].1.truthy("temporary")) {
            return;
        }
        // Not written yet, or gone: the next save writes it.
        if let Ok(handle) = fs::OpenOptions::new().write(true).open(file) {
            let _ = handle.set_modified(SystemTime::now());
        }
    }

    /// After a compaction: the session's next turn starts from what is current.
    pub fn stale(&mut self, key: &str) {
        let Some(record) = self.get(key) else { return };
        if record.truthy("stale") {
            return;
        }
        record.insert("stale".into(), true.into());
        self.save(key);
    }

    /// Forgets a session's record, held and written.
    pub fn delete(&mut self, key: &str) {
        if let Some(at) = self.held(key) {
            self.records.remove(at);
        }
        if let Some(file) = self.file(key) {
            let _ = remove_file(&file);
        }
    }

    /// The files of the records, whatever is in them.
    /// The files of the records as they are on disk now.
    pub fn files(&self) -> Vec<PathBuf> {
        self.dir.as_ref().and_then(|dir| fs::read_dir(dir).ok()).into_iter().flatten().flatten().map(|entry| entry.path()).collect()
    }

    /// How often something a session may have been told went out of date. Whoever reads what a session is told, and then keeps it
    /// here, reads it again when this moved in between: memory the person removed meanwhile must not get into a record.
    pub fn outdated(&self) -> u64 {
        self.outdated
    }

    /// Has every record `matches` picks begin afresh at its session's next turn, and keeps no more of its
    /// text meanwhile: memory the person removed must not stay in a prompt or on disk.
    pub fn stale_where(&mut self, matches: &dyn Fn(&Map) -> bool) {
        self.outdated += 1;
        let ended = |record: &mut Map| {
            record.insert("stale".into(), true.into());
            record.insert("parts".into(), Value::Object(Map::new()));
            record.insert("told".into(), Value::Object(Map::new()));
        };
        for (_, record) in &mut self.records {
            if matches(record) {
                ended(record);
            }
        }
        for file in self.files() {
            // A damaged or half-written file: the sweep removes it in time.
            let Some(Value::Object(mut record)) = fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str(&text).ok()) else { continue };
            if !matches(&record) {
                continue;
            }
            ended(&mut record);
            let mut open = fs::OpenOptions::new();
            open.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
            if let Ok(mut handle) = open.open(&file) {
                let _ = handle.write_all(js::stringify(&Value::Object(record)).as_bytes());
            }
        }
    }

    /// Removes every record `matches` picks, held or written: those of a deleted chat or bot, whose memory
    /// and context text must not outlive it.
    pub fn forget(&mut self, matches: &dyn Fn(&Map) -> bool) {
        self.outdated += 1;
        self.records.retain(|(_, record)| !matches(record));
        for file in self.files() {
            // A damaged or half-written file: the sweep removes it in time.
            if let Some(Value::Object(record)) = fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str(&text).ok())
                && matches(&record)
            {
                let _ = remove_file(&file);
            }
        }
    }

    /// Removes the records no session has used for `days` (each turn of a session writes or reads its
    /// own). Gives how many.
    pub fn sweep(&self, days: f64, now: i64) -> usize {
        Self::sweep_files(self.files(), days, now)
    }

    /// [`Self::sweep`] of files that were listed before ([`Self::files`]), for whoever shares the records with turns: there
    /// can be thousands, and a turn that wants its own would wait for all of them.
    pub fn sweep_files(files: Vec<PathBuf>, days: f64, now: i64) -> usize {
        let mut removed = 0;
        for file in files {
            let Some(modified) = fs::metadata(&file).ok().and_then(|meta| meta.modified().ok()).and_then(|time| time.duration_since(UNIX_EPOCH).ok()) else {
                continue;
            };
            if now as f64 - modified.as_secs_f64() * 1000.0 < days * 86_400_000.0 {
                continue;
            }
            if remove_file(&file).is_ok() {
                removed += 1;
            }
        }
        removed
    }
}
