//! What a session was told when it began, kept so the start of every request stays the same. Follows
//! desktop/session-prompts.mjs.
//!
//! A model's prompt cache holds the start of a request: its tools, then its system prompt, then the
//! conversation. A request that changes any of it pays for the whole of it again. So a session's system
//! prompt and tool list are fixed when it begins, and stay byte for byte the same on every turn of it,
//! including after Botkins or the harness restarts or is updated:
//!   - Every part of a bot's instructions is taken as it was: its profile files and the person's
//!     instructions, its memory, the project, its team, its skills. When one changes, the turn's own
//!     message tells the model what changed ([`context_note`]), once; the system prompt stays as it was.
//!   - The tools are those the session began with, in a fixed order (by name). A tool that isn't there
//!     for a turn stays listed and says why when it is called. A tool that first appears later is
//!     added, which changes the list once ([`stable_tools`]).
//!   - Each MCP server Botkins runs stays on the side it began on.
//!
//! A compaction rewrites the conversation, so what is current goes into the prompt then, and the notes
//! are dropped ([`SessionPrompts::renew`]). A new session starts afresh: a new chat, a restart of its
//! session, another model or audience, or something that was erased.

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

/// The parts that seldom change, as a context note names them. A change to one is told whole, never cut.
/// `skills`, `guidance` and `mode` are the harness's own words, which it tells when a session opens.
pub const INSTRUCTION_PARTS: [(&str, &str); 10] = [
    ("mode", "Whether somebody is there"),
    ("head", "How you work in Botkins"),
    ("group", "This group"),
    ("sessions", "Your past chats"),
    ("extra", "This work"),
    ("channel", "This channel"),
    ("profile", "Your profile"),
    ("own", "The person's instructions for you"),
    ("skills", "Your skills"),
    ("guidance", "The folder's own instructions"),
];

/// The start of a note that tells a session what changed in what it was told.
pub const NOTE_HEAD: &str = bk_proto::session::CONTEXT_NOTE;
/// UTF-8 byte cap for what is new in one part that can be looked up, in one context note.
pub const CONTEXT_NOTE_PART_MAX_BYTES: usize = 2048;
/// How much of a line that no longer applies such a part repeats, in characters: enough to know it by.
const GONE_LINE: usize = 200;

fn block(head: &str, mark: char, lines: &[String]) -> String {
    let lines: Vec<String> = lines.iter().map(|line| format!("{mark} {line}")).collect();
    format!("{head}\n{}", lines.join("\n"))
}

/// One part's changes as text. What is new is cut to `max_bytes` (UTF-8) with a line that says how many were left out.
/// What no longer applies is always named: nothing else would tell the model.
fn format_part(label: &str, added: &[String], removed: &[String], max_bytes: Option<usize>) -> String {
    let (now, gone) = (format!("{label}, now also:"), format!("{label}, no longer:"));
    let mut blocks = Vec::new();
    let whole = if added.is_empty() { String::new() } else { block(&now, '+', added) };
    match max_bytes.filter(|most| whole.len() > *most) {
        Some(most) => {
            let trailer = |omitted: usize| format!("+ {omitted} more changes to {label}; search memory for the rest");
            let kept = (1..added.len()).rev().find(|kept| block(&now, '+', &added[..*kept]).len() + 1 + trailer(added.len() - kept).len() <= most);
            blocks.extend(kept.map(|kept| block(&now, '+', &added[..kept])));
            blocks.push(trailer(added.len() - kept.unwrap_or(0)));
        }
        None if whole.is_empty() => {}
        None => blocks.push(whole),
    }
    if !removed.is_empty() {
        let short = |line: &String| if js::len(line) > GONE_LINE { format!("{}…", js::head(line, GONE_LINE)) } else { line.clone() };
        let removed: Vec<String> = if max_bytes.is_some() { removed.iter().map(short).collect() } else { removed.to_vec() };
        blocks.push(block(&gone, '-', &removed));
    }
    blocks.join("\n")
}

/// A change to instructions: its lines, or the whole text when that is shorter.
fn format_instructions(label: &str, before: &Value, after: &Value) -> String {
    let Delta { added, removed } = delta(&placed_lines(before), &placed_lines(after));
    if added.is_empty() && removed.is_empty() {
        return String::new();
    }
    let lines = lines_of(after);
    if lines.is_empty() {
        return format!("{label}, now empty: what it said before no longer applies.");
    }
    let whole = format!("{label}, now in full (what it said before no longer applies):\n{}", lines.join("\n"));
    let changes = format_part(label, &added, &removed, None);
    if changes.len() < whole.len() { changes } else { whole }
}

/// The profile files in a prompt's profile part, each with its text.
fn profile_files(text: &str) -> Vec<(&str, &str)> {
    const OPENS: &str = "<bot_profile_file name=\"";
    const CLOSES: &str = "\n</bot_profile_file>";
    let mut files = Vec::new();
    let mut rest = text;
    while let Some((_, after)) = rest.split_once(OPENS) {
        let Some(((name, _), (body, more))) = after.split_once('"').zip(after.split_once(">\n").and_then(|(_, body)| body.split_once(CLOSES))) else { break };
        files.push((name, body));
        rest = more;
    }
    files
}

/// Each profile file that changed, under its own name.
fn format_profile(before: &Value, after: &Value) -> Vec<String> {
    let (before, after) = (profile_files(before.as_str().unwrap_or_default()), profile_files(after.as_str().unwrap_or_default()));
    let mut names: Vec<&str> = after.iter().chain(&before).map(|(name, _)| *name).collect();
    let mut seen = HashSet::new();
    names.retain(|name| seen.insert(*name));
    let text = |files: &[(&str, &str)], name: &str| Value::from(files.iter().find(|(file, _)| *file == name).map_or("", |(_, text)| *text));
    names.into_iter().map(|name| format_instructions(&format!("Your {name}"), &text(&before, name), &text(&after, name))).collect()
}

/// What a session is told of who is there: `mode` is "unattended", "autonomous" or "attended".
fn mode_told(mode: &Value) -> Value {
    match mode.as_str().unwrap_or_default() {
        "unattended" => "Nobody watches this turn. Work until the task is done: don't stop to ask, make reasonable assumptions and say which.".into(),
        "autonomous" => "The person approved all actions and may be away. Work until the task is done, make reasonable assumptions and say which, and ask only in the situations your instructions name.".into(),
        "attended" => "The person is here. Look for the answer first, and ask when a choice that matters stays open.".into(),
        _ => Value::Null,
    }
}

fn lines_of(text: &Value) -> Vec<String> {
    let text = if text.is_null() { String::new() } else { js::string(text) };
    text.split('\n').map(|line| js::trim(line).to_owned()).filter(|line| !line.is_empty()).collect()
}

/// The lines of a text, each with the heading it stands under: the same line says something else elsewhere.
fn placed_lines(text: &Value) -> Vec<String> {
    let mut under = String::new();
    let place = |line: String| {
        if line.starts_with('#') {
            under.clone_from(&line);
            line
        } else if under.is_empty() {
            line
        } else {
            format!("[{under}] {line}")
        }
    };
    lines_of(text).into_iter().map(place).collect()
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
    delta(&lines_of(before), &lines_of(after))
}

fn delta(left: &[String], right: &[String]) -> Delta {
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
    Delta { added: take(right, left), removed: take(left, right) }
}

/// The note that tells a session what changed in its instructions since it was last told, or "" when
/// nothing did. `told` is what the session knows (its system prompt, then each note it was given); `now`
/// is the parts as they are. It has no empty line in it, so that its end can be found
/// ([`bk_proto::session::without_note`]).
pub fn context_note(told: &Value, now: &Value) -> String {
    let mut sections = Vec::new();
    for (part, label) in INSTRUCTION_PARTS {
        let (before, after) = (told.at(part), now.at(part));
        if before == after {
            continue;
        }
        match part {
            "profile" => sections.extend(format_profile(before, after)),
            "mode" => sections.push(format_instructions(label, &mode_told(before), &mode_told(after))),
            _ => sections.push(format_instructions(label, before, after)),
        }
    }
    for (part, label) in LIVE_PARTS {
        let (before, after) = (told.at(part), now.at(part));
        // What may be told and what never is stand in one file.
        let own = part == "tools" || part == "preferences";
        let Delta { added, removed } = if own { delta(&placed_lines(before), &placed_lines(after)) } else { line_delta(before, after) };
        sections.push(format_part(label, &added, &removed, (!own).then_some(CONTEXT_NOTE_PART_MAX_BYTES)));
    }
    sections.retain(|section| !section.is_empty());
    if sections.is_empty() {
        String::new()
    } else {
        format!("{NOTE_HEAD} These replace what your instructions and earlier notes said where they differ: the newest counts.\n{}", sections.join("\n"))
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

/// Whether a record still has what its session was told ([`SessionPrompts::stale_where`] takes it out).
pub fn holds(record: &Map) -> bool {
    record.object("parts").is_some_and(|parts| !parts.is_empty())
}

/// The parts of its instructions as a session knows them: those of its prompt, and what it was told since.
pub fn told_parts(record: &Map) -> Map {
    let mut parts = record.object("parts").cloned().unwrap_or_default();
    parts.extend(record.object("told").cloned().unwrap_or_default());
    parts
}

/// Notes in a record that its session was told of the parts as they are in `now`.
pub fn note_told(record: &mut Map, now: &Map) {
    let told: Map = now.iter().filter(|(name, text)| record.at("parts").at(name) != *text).map(|(name, text)| (name.clone(), text.clone())).collect();
    record.insert("told".into(), Value::Object(told));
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
/// `{ key, chatId, botId, basis, parts, told, tools, untold?, missing?, loading?, routes, stale? }`
///
/// `chatId` and `botId` say whose session it is (for [`SessionPrompts::forget`]); `basis` is the digest
/// of what starts a new record when it changes; `parts` the parts of the instructions, word for word as
/// the system prompt has them; `told` those that it was told of since, as they were then ([`told_parts`]);
/// `tools` the tools the session lists, without handlers; `untold` and `missing` what [`tool_changes`] keeps; `routes` which
/// side each MCP server is on; `stale` is set after a compaction: the next turn starts a new record,
/// unless the prompt was renewed right after it ([`SessionPrompts::renew`]).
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

    /// A compaction was followed by a request with these parts in its system prompt: the session goes on
    /// from them, and has nothing left to be told of. Not when what it was told had to go meanwhile.
    pub fn renew(&mut self, key: &str, parts: &Map) {
        let Some(record) = self.get(key).filter(|record| holds(record)) else { return };
        if !record.truthy("stale") && record.object("parts") == Some(parts) && record.object("told").is_none_or(Map::is_empty) {
            return;
        }
        record.insert("parts".into(), Value::Object(parts.clone()));
        record.insert("told".into(), Value::Object(Map::new()));
        record.shift_remove("stale");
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

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    fn note(before: &Value, after: &Value) -> String {
        context_note(before, after).split_once('\n').map(|(_, sections)| sections.to_owned()).unwrap_or_default()
    }

    fn profile(files: &[(&str, &str)]) -> Value {
        let files: Vec<String> = files.iter().map(|(name, text)| format!("<bot_profile_file name=\"{name}\">\n{text}\n</bot_profile_file>")).collect();
        json!({"profile": format!("\n\n## Bot profile\n{}", files.join("\n\n"))})
    }

    const RULES: &str = "# Rules\n- Answer in one paragraph, whatever is asked.\n- Check the calendar before a time is named.\n- Say which file was changed.";

    #[test]
    fn a_changed_line_of_a_profile_file_is_told_with_its_place_and_what_it_replaces() {
        let before = profile(&[("AGENTS.md", RULES), ("USER.md", "Likes tea.")]);
        let after = profile(&[("AGENTS.md", &RULES.replace("one paragraph", "two")), ("USER.md", "Likes tea.")]);
        assert_eq!(
            note(&before, &after),
            "Your AGENTS.md, now also:\n+ [# Rules] - Answer in two, whatever is asked.\nYour AGENTS.md, no longer:\n- [# Rules] - Answer in one paragraph, whatever is asked."
        );
        // A file that is mostly another one is told whole, and one that is gone says so.
        assert_eq!(
            note(&before, &profile(&[("AGENTS.md", "Be kind.\n\nBe quick.")])),
            "Your AGENTS.md, now in full (what it said before no longer applies):\nBe kind.\nBe quick.\nYour USER.md, now empty: what it said before no longer applies."
        );
        assert_eq!(context_note(&before, &before), "");
    }

    #[test]
    fn a_line_that_moves_under_another_heading_is_told() {
        let list = |tell: &str, never: &str| json!({"preferences": format!("## Tell me about\n{tell}\n## Never tell me about\n{never}")});
        assert_eq!(
            note(&list("- Flights\n- Sports", "- Spam"), &list("- Flights", "- Spam\n- Sports")),
            "Proactive preferences, now also:\n+ [## Never tell me about] - Sports\nProactive preferences, no longer:\n- [## Tell me about] - Sports"
        );
    }

    #[test]
    fn what_no_longer_applies_is_named_however_much_is_new() {
        let long = (0..60).map(|at| format!("- fact {at} {}", "x".repeat(80))).collect::<Vec<_>>().join("\n");
        let told = note(&json!({"memory": "- The old address."}), &json!({"memory": long}));
        assert!(told.contains("more changes to Your memory; search memory for the rest\nYour memory, no longer:\n- - The old address."), "{told}");
        assert!(told.len() < CONTEXT_NOTE_PART_MAX_BYTES + 100);
    }

    #[test]
    fn who_is_there_is_told_in_words() {
        let told = note(&json!({"mode": "attended"}), &json!({"mode": "unattended"}));
        assert!(told.starts_with("Whether somebody is there, now in full") && told.contains("Nobody watches this turn."), "{told}");
        // A session from before has none, and there is nothing to compare.
        assert_eq!(note(&json!({"mode": "attended"}), &json!({"mode": "attended"})), "");
    }

    #[test]
    fn a_renewed_record_goes_on_from_its_new_parts_unless_they_had_to_go() {
        let folder = tempfile::tempdir().unwrap();
        let mut records = SessionPrompts::new(Some(folder.path().to_owned()));
        let map = |value: Value| value.as_object().cloned().unwrap();
        records.set("a", map(json!({"basis": "b", "parts": {"own": "one"}, "told": {"own": "two"}, "tools": [], "routes": {}})), false);
        records.stale("a");
        let now = map(json!({"own": "two"}));
        records.renew("a", &now);
        let mut again = SessionPrompts::new(Some(folder.path().to_owned()));
        let record = again.get("a").unwrap();
        assert!(!record.truthy("stale") && record.object("parts") == Some(&now) && told_parts(record) == now);
        let next = map(json!({"own": "three"}));
        note_told(record, &next);
        assert_eq!((record.object("parts"), told_parts(record)), (Some(&now), next));
        records.stale_where(&|_| true);
        records.renew("a", &now);
        assert!(records.get("a").is_some_and(|record| record.truthy("stale") && !holds(record)));
    }
}
