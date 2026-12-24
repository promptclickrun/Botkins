//! What learning keeps for each bot on disk, in `<data>/hill-climber/<bot>/`: the state, the friction
//! signals, the ledger of changes with their verdicts, and the content-free repair threads in memory's
//! alignment folder. Every file stays readable for the JavaScript host.
//!
//! Follows the file parts of `hill-climber.mjs`: recorder files, ledger, scoring, pending signals and
//! the import of the marketplace plugin's data.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use bk_base::{
    Error, Json, Map, Result, Value, js,
    json::{self, json},
    time,
};

use crate::{
    files::{private_dir, read_text, write_atomic},
    jsre::try_re,
    policy::base36,
    profile::{display_change, profile_line_hash, without_bullet},
    scoring::{DAY, HOUR, SIGNAL_DAYS, Window, day_of, judge, key_of, scope_of, target_key, window_stats},
    text::{clip, pattern_key, scrub},
};

const SIGNALS_MAX_BYTES: usize = 1_500_000;
const REPAIRS_MAX_OPEN: usize = 200;
const REPAIRS_MAX_BYTES: u64 = 64 * 1024;
const ULID_ALPHA: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Whether this is the id of a bot (`/^[\w-]{1,80}$/`).
pub fn valid_bot(id: &str) -> bool {
    bk_memory::guard::is_bot_id(id)
}

/// A time-ordered id: ten characters of the time, sixteen of chance (`ulid`).
pub fn ulid(now: i64) -> String {
    let mut t = now.max(0);
    let mut time_part = Vec::new();
    for _ in 0..10 {
        time_part.push(ULID_ALPHA[(t % 32) as usize]);
        t /= 32;
    }
    time_part.reverse();
    let bytes = bk_base::random_bytes::<16>();
    let mut out = String::from_utf8_lossy(&time_part).into_owned();
    out.extend(bytes.iter().map(|byte| ULID_ALPHA[(byte & 31) as usize] as char));
    out
}

/// A short random suffix of an id (`randomUUID().slice(0, n)`).
pub fn suffix(count: usize) -> String {
    let uuid = bk_base::uuid();
    js::head(&uuid, count).to_owned()
}

/// The lines of a JSON-lines file that parse, in order. A missing file has none.
pub fn read_lines(file: &Path) -> Vec<Value> {
    let Some(text) = read_text(file) else { return Vec::new() };
    text.split('\n').filter(|line| !line.is_empty()).filter_map(|line| serde_json::from_str(line).ok()).collect()
}

/// Appends one line to a file that only the person reads.
pub fn append_line(file: &Path, line: &str) -> Result<()> {
    let mut handle = open_append(file)?;
    handle.write_all(line.as_bytes())?;
    Ok(())
}

#[cfg(unix)]
fn open_append(file: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().append(true).create(true).mode(0o600).open(file)
}

#[cfg(not(unix))]
fn open_append(file: &Path) -> std::io::Result<fs::File> {
    fs::OpenOptions::new().append(true).create(true).open(file)
}

fn row_line(row: &Value) -> String {
    format!("{}\n", js::stringify(row))
}

/// The folder of the files: `<data>/hill-climber`, and the data folder for the repair threads.
#[derive(Clone, Debug)]
pub struct Store {
    data: PathBuf,
    root: PathBuf,
}

/// The scoring of one open change, and what is needed to score it.
#[derive(Clone, Copy, Debug)]
pub struct ScoreOptions {
    pub now: i64,
    pub window_days: i64,
    pub min_turns: f64,
}

impl Store {
    /// The store of a workspace's data folder.
    pub fn new(data: &Path) -> Self {
        Self { data: data.to_path_buf(), root: data.join("hill-climber") }
    }

    /// `<data>/hill-climber`.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The folder of one bot's files, made when it is not there.
    pub fn dir(&self, bot: &str) -> Result<PathBuf> {
        if !valid_bot(bot) {
            return Err(Error::new("Unknown bot"));
        }
        let dir = self.root.join(bot);
        private_dir(&dir)?;
        Ok(dir)
    }

    /// The state of a bot's learning: turns per day, what was reviewed, the retros of today.
    pub fn state(&self, bot: &str) -> Value {
        let parsed = self.dir(bot).ok().and_then(|dir| read_text(&dir.join("state.json"))).and_then(|text| serde_json::from_str::<Value>(&text).ok());
        parsed.filter(Value::is_object).unwrap_or_else(|| json!({}))
    }

    /// Writes the state of a bot.
    pub fn save_state(&self, bot: &str, state: &Value) -> Result<()> {
        write_atomic(&self.dir(bot)?.join("state.json"), js::stringify(state).as_bytes())
    }

    /// Every recorded signal of a bot.
    pub fn signals(&self, bot: &str) -> Vec<Value> {
        self.dir(bot).map(|dir| read_lines(&dir.join("signals.jsonl"))).unwrap_or_default()
    }

    /// Appends a signal, and trims the file when it is over 1.5 MB.
    pub fn append(&self, bot: &str, record: &Value) -> Result<()> {
        let file = self.dir(bot)?.join("signals.jsonl");
        append_line(&file, &row_line(record))?;
        if fs::metadata(&file).map(|meta| meta.len() as usize).unwrap_or(0) > SIGNALS_MAX_BYTES {
            self.trim(bot, json::whole(record.at("t")).unwrap_or(0))?;
        }
        Ok(())
    }

    /// Keeps the last 90 days, and the newer half when that is still too big.
    pub fn trim(&self, bot: &str, now: i64) -> Result<()> {
        let file = self.dir(bot)?.join("signals.jsonl");
        let mut kept: Vec<Value> =
            read_lines(&file).into_iter().filter(|row| row.at("t").as_f64().is_some_and(|t| now as f64 - t <= (SIGNAL_DAYS * DAY) as f64)).collect();
        let text = |kept: &[Value]| {
            let lines: Vec<String> = kept.iter().map(js::stringify).collect();
            format!("{}{}", lines.join("\n"), if kept.is_empty() { "" } else { "\n" })
        };
        while kept.len() > 1 && text(&kept).len() > SIGNALS_MAX_BYTES {
            kept.drain(..kept.len() / 2);
        }
        write_atomic(&file, text(&kept).as_bytes())
    }

    /// Forgets everything learned for a bot.
    pub fn remove_bot(&self, bot: &str) {
        if valid_bot(bot) {
            let _ = fs::remove_dir_all(self.root.join(bot));
        }
    }

    // ── Content-free repair threads (§7.6) ──

    fn repairs_file(&self, bot: &str) -> Result<PathBuf> {
        if !valid_bot(bot) {
            return Err(Error::new("Invalid bot id."));
        }
        Ok(self.data.join("memory").join(bot).join("alignment").join("repairs.jsonl"))
    }

    /// All non-tombstone repair records for a bot (open and closed, content-free).
    pub fn repairs(&self, bot: &str) -> Vec<Value> {
        let Ok(file) = self.repairs_file(bot) else { return Vec::new() };
        let mut by_id: Vec<(String, Value)> = Vec::new();
        for row in read_lines(&file) {
            let Some(id) = row.text("id").map(str::to_owned) else { continue };
            by_id.retain(|(seen, _)| *seen != id || !row.truthy("tombstone"));
            if row.truthy("tombstone") {
                continue;
            }
            match by_id.iter_mut().find(|(seen, _)| *seen == id) {
                Some(slot) => slot.1 = row,
                None => by_id.push((id, row)),
            }
        }
        by_id.into_iter().map(|(_, row)| row).collect()
    }

    /// Active open repair records for a bot (never holds chat text).
    pub fn open_repairs(&self, bot: &str) -> Vec<Value> {
        self.repairs(bot).into_iter().filter(|row| row.text("status") == Some("open")).collect()
    }

    /// The single `Open repairs` line for the next owner turn's note, or "" when none apply.
    pub fn open_repairs_note(&self, bot: &str, chat_id: Option<&str>) -> String {
        let mut open = self.open_repairs(bot);
        if let Some(chat_id) = chat_id.filter(|id| !id.is_empty()) {
            open.retain(|row| {
                let chats: Vec<&str> = row.list("source").iter().filter_map(|source| source.filled("chatId")).collect();
                chats.is_empty() || chats.contains(&chat_id)
            });
        }
        if open.is_empty() {
            return String::new();
        }
        let mut labels: Vec<&str> = Vec::new();
        for label in open.iter().filter_map(|row| row.filled("label")) {
            if !labels.contains(&label) {
                labels.push(label);
            }
        }
        if labels.is_empty() { String::new() } else { format!("\nOpen repairs: {}\n", labels.join(", ")) }
    }

    /// Opens a content-free repair thread in `memory/<bot>/alignment/repairs.jsonl` (no model call).
    /// `index` and `message_time` are the message's place in the chat and its time.
    #[allow(clippy::too_many_arguments)] // The JS takes the same eight; a bag of them would only be built to be taken apart.
    pub fn open_repair(
        &self,
        bot: &str,
        label: &str,
        chat_id: &str,
        index: usize,
        message_time: Option<i64>,
        source_refs: Option<&[Value]>,
        now: i64,
    ) -> Result<Option<Value>> {
        if !valid_bot(bot) || label.is_empty() || chat_id.is_empty() {
            return Ok(None);
        }
        let open = self.open_repairs(bot);
        if open.len() >= REPAIRS_MAX_OPEN {
            return Ok(None);
        }
        // Avoid duplicating an identical open repair in the same chat within 60 minutes.
        let again = open.iter().any(|row| {
            row.text("label") == Some(label)
                && row.list("source").iter().any(|source| source.text("chatId") == Some(chat_id))
                && time::parse(row.text("openedAt").unwrap_or_default()).is_some_and(|opened| now - opened < HOUR)
        });
        if again {
            return Ok(None);
        }
        let file = self.repairs_file(bot)?;
        if let Some(parent) = file.parent() {
            private_dir(parent)?;
        }
        let size = fs::metadata(&file).map(|meta| meta.len()).ok();
        if size.is_some_and(|size| size >= REPAIRS_MAX_BYTES) {
            return Ok(None);
        }
        let primary = json!({"type": "chat", "chatId": chat_id, "message": index, "messageTime": message_time.unwrap_or(now), "botId": bot});
        let mut source: Vec<Value> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for reference in source_refs.unwrap_or_default().iter().chain(std::iter::once(&primary)) {
            let Some(chat) = reference.text("chatId") else { continue };
            let Some(message) = json::whole(reference.at("message")).filter(|message| *message >= 0) else { continue };
            if reference.text("type") != Some("chat") {
                continue;
            }
            let key = format!("{chat}#{message}");
            if seen.contains(&key) {
                continue;
            }
            seen.push(key);
            source.push(reference.clone());
        }
        let tail = source.split_off(source.len().saturating_sub(6));
        let record =
            json!({"v": 1, "id": format!("rep_{}", ulid(now)), "kind": "repair", "label": label, "source": tail, "openedAt": time::iso(now), "status": "open"});
        let line = row_line(&record);
        if size.is_some_and(|size| size + line.len() as u64 > REPAIRS_MAX_BYTES) {
            return Ok(None);
        }
        append_line(&file, &line)?;
        Ok(Some(record))
    }

    // ── Ledger ──

    /// The rows of a bot's ledger: changes and the verdicts on them.
    pub fn ledger_rows(&self, bot: &str) -> Vec<Value> {
        self.dir(bot).map(|dir| read_lines(&dir.join("ledger.jsonl"))).unwrap_or_default()
    }

    /// Changes with their latest verdict, newest last. `extra` are rows a review has not written yet.
    pub fn ledger(&self, bot: &str, last: usize, extra: Option<&[Value]>) -> Vec<Value> {
        let mut rows = self.ledger_rows(bot);
        if let Some(extra) = extra {
            rows.extend(extra.iter().cloned());
        }
        let mut verdicts: Vec<(String, Value)> = Vec::new();
        for row in &rows {
            let Some(of) = row.filled("of") else { continue };
            let mut found = Map::new();
            found.insert("verdict".into(), row.at("verdict").clone());
            found.insert("note".into(), row.at("note").clone());
            found.insert("decidedAt".into(), row.at("at").clone());
            if row.text("by") == Some("owner") {
                found.insert("by".into(), "owner".into());
            }
            match verdicts.iter_mut().find(|(id, _)| id == of) {
                Some(slot) => slot.1 = Value::Object(found),
                None => verdicts.push((of.to_owned(), Value::Object(found))),
            }
        }
        let mut out: Vec<Value> = rows
            .into_iter()
            .filter(|row| !row.truthy("of"))
            .map(|mut row| {
                if !row.truthy("scope") {
                    row["scope"] = scope_of(row.at("target"), &Value::Null).into();
                }
                if let Some((_, found)) = row.text("id").and_then(|id| verdicts.iter().find(|(of, _)| of == id)) {
                    for (key, value) in found.as_object().into_iter().flatten() {
                        // A field the verdict does not have is undefined there, which replaces the change's own.
                        if value.is_null() {
                            if let Some(map) = row.as_object_mut() {
                                map.shift_remove(key);
                            }
                        } else {
                            row[key.as_str()] = value.clone();
                        }
                    }
                }
                row
            })
            .collect();
        let skip = out.len().saturating_sub(last);
        out.drain(..skip);
        out
    }

    /// Checks a change a review wants to log and makes its record, without writing it. `existing` is the ledger the check is against.
    pub fn build_log_record(&self, bot: &str, entry: &Value, now: i64, extra: &Value, existing: &[Value]) -> Result<Value> {
        for key in ["target", "change", "why"] {
            if entry.text(key).is_none_or(|text| js::trim(text).is_empty()) {
                return Err(Error::new(format!("Give {key}.")));
            }
        }
        if entry.truthy("watch") {
            let watch = crate::text::display(entry.at("watch"));
            try_re(&watch, "i").map_err(Error::new)?;
        }
        let target = clip(entry.text("target").unwrap_or_default(), 200);
        let tkey = target_key(&Value::from(target.as_str()));
        if existing.iter().any(|row| !row.truthy("verdict") && target_key(row.at("target")) == tkey) {
            return Err(Error::new(format!("A change to {target} is still being watched. Wait for its verdict before changing it again.")));
        }
        let mut metadata = extra.as_object().cloned().unwrap_or_default();
        let copies = metadata.shift_remove("verifiedProfileCopies");
        let memory_line = metadata.shift_remove("verifiedMemoryLine");
        let memory_copies = metadata.shift_remove("verifiedMemoryCopies");
        let mut record = Map::new();
        record.insert("id".into(), format!("c{}{}", base36(now.max(0) as u64), suffix(4)).into());
        record.insert("at".into(), time::iso(now).into());
        record.insert("bot".into(), bot.into());
        record.insert("target".into(), target.clone().into());
        let change_text = entry.text("change").unwrap_or_default();
        record.insert("change".into(), display_change(change_text).into());
        record.insert("why".into(), scrub(&clip(entry.text("why").unwrap_or_default(), 600)).into());
        for key in ["evidence", "watch", "undo", "revalidate", "pattern"] {
            if let Some(text) = entry.filled(key) {
                record.insert(key.into(), scrub(&clip(text, 600)).into());
            }
        }
        record.insert("scope".into(), scope_of(&Value::from(target.as_str()), entry.at("scope")).into());
        for (key, value) in metadata {
            record.insert(key, value);
        }
        let mut record = Value::Object(record);
        if copies.as_ref().is_some_and(json::truthy) {
            let body = without_bullet(change_text);
            let mut identity = Map::new();
            identity.insert("hash".into(), profile_line_hash(&record, change_text).into());
            if body != change_text {
                identity.insert("bodyHash".into(), profile_line_hash(&record, body).into());
            }
            identity.insert("copies".into(), copies.unwrap_or_default());
            record["profileIdentity"] = Value::Object(identity);
        }
        if let Some(line) = memory_line.as_ref().filter(|line| json::truthy(line)) {
            record["addedIdentity"] =
                json!({"kind": "memory", "hash": profile_line_hash(&record, &crate::text::display(line)), "copies": memory_copies.unwrap_or(Value::Null)});
        }
        Ok(record)
    }

    /// Records a change in the ledger.
    pub fn log(&self, bot: &str, entry: &Value, now: i64, extra: &Value) -> Result<Value> {
        let existing = self.ledger(bot, usize::MAX, None);
        let record = self.build_log_record(bot, entry, now, extra, &existing)?;
        append_line(&self.dir(bot)?.join("ledger.jsonl"), &row_line(&record))?;
        Ok(record)
    }

    /// Checks a verdict and makes its record, without writing it. Gives the change it is about, and the record.
    pub fn build_verdict_record(&self, id: &str, verdict: &str, note: Option<&str>, now: i64, extra: &Value, existing: &[Value]) -> Result<(Value, Value)> {
        if !["kept", "reverted"].contains(&verdict) {
            return Err(Error::new("The verdict is kept or reverted."));
        }
        let Some(change) = existing.iter().find(|row| row.text("id") == Some(id)) else { return Err(Error::new(format!("No change {id}."))) };
        if let Some(done) = change.filled("verdict") {
            return Err(Error::new(format!("That change was already {done}.")));
        }
        let mut record = Map::new();
        record.insert("at".into(), time::iso(now).into());
        record.insert("of".into(), id.into());
        record.insert("verdict".into(), verdict.into());
        if let Some(note) = note.filter(|note| !note.is_empty()) {
            record.insert("note".into(), clip(note, 300).into());
        }
        for (key, value) in extra.as_object().into_iter().flatten() {
            record.insert(key.clone(), value.clone());
        }
        Ok((change.clone(), Value::Object(record)))
    }

    /// Records a verdict on a change in the ledger.
    pub fn decide(&self, bot: &str, id: &str, verdict: &str, note: Option<&str>, now: i64, extra: &Value) -> Result<Value> {
        let existing = self.ledger(bot, usize::MAX, None);
        let (_, record) = self.build_verdict_record(id, verdict, note, now, extra, &existing)?;
        append_line(&self.dir(bot)?.join("ledger.jsonl"), &row_line(&record))?;
        Ok(record)
    }

    /// Appends rows a review kept back until it was done.
    pub fn append_ledger(&self, bot: &str, rows: &[Value]) -> Result<()> {
        let file = self.dir(bot)?.join("ledger.jsonl");
        for row in rows {
            append_line(&file, &row_line(row))?;
        }
        Ok(())
    }

    /// Each open change scored: friction before against after, with keep, revert or wait.
    pub fn score(&self, bot: &str, options: ScoreOptions) -> Vec<Value> {
        let state = self.state(bot);
        let signals = self.signals(bot);
        let turns = state.at("turns");
        let day_start = |t: i64| t.div_euclid(DAY) * DAY;
        let mut out = Vec::new();
        for change in self.ledger(bot, usize::MAX, None).iter().filter(|row| !row.truthy("verdict")) {
            let watch = change.filled("watch").and_then(|watch| try_re(watch, "i").ok());
            let change_day = day_start(time::parse(change.text("at").unwrap_or_default()).unwrap_or(0));
            let window = options.window_days * DAY;
            // The change's own day is left out of both sides: turns are counted per day.
            let before: Window = window_stats(&signals, turns, (change_day - window) as f64, change_day as f64, watch.as_ref());
            let after: Window =
                window_stats(&signals, turns, (change_day + DAY) as f64, (options.now + 1).min(change_day + DAY + window) as f64, watch.as_ref());
            let (verdict, reason) = judge(&before, &after, watch.is_some(), options.min_turns);
            let mut row = Map::new();
            for key in ["id", "at", "target", "change", "scope"] {
                row.insert(key.into(), change.at(key).clone());
            }
            for key in ["undo", "watch", "revalidate"] {
                if change.truthy(key) {
                    row.insert(key.into(), change.at(key).clone());
                }
            }
            row.insert("before".into(), before.to_value());
            row.insert("after".into(), after.to_value());
            row.insert("verdict".into(), verdict.into());
            row.insert("reason".into(), reason.into());
            out.push(Value::Object(row));
        }
        out
    }

    /// Unreviewed signals of a bot, one group per pattern, most frequent first. `epoch` is the policy's, when it is in force.
    pub fn pending(&self, bot: &str, now: i64, epoch: Option<i64>) -> Vec<Value> {
        let since = self.state(bot).at("reviewed").as_f64().unwrap_or(0.0);
        struct Group {
            row: Map,
            chats: Vec<Value>,
            first: f64,
            last: f64,
        }
        let mut groups: Vec<(String, Group)> = Vec::new();
        for row in self.signals(bot) {
            if epoch.is_some_and(|epoch| json::whole(row.at("epoch")) != Some(epoch)) {
                continue;
            }
            let t = row.at("t").as_f64().unwrap_or(f64::NAN);
            if t.is_nan() || t <= since || now as f64 - t > (SIGNAL_DAYS * DAY) as f64 {
                continue;
            }
            let key = key_of(&row);
            let at = match groups.iter().position(|(seen, _)| *seen == key) {
                Some(at) => at,
                None => {
                    let mut base = Map::new();
                    base.insert("key".into(), key.clone().into());
                    base.insert("kind".into(), row.at("kind").clone());
                    base.insert("count".into(), 0.into());
                    base.insert("chats".into(), Value::Null);
                    base.insert("first".into(), Value::Null);
                    base.insert("last".into(), Value::Null);
                    base.insert("samples".into(), json!([]));
                    groups.push((key, Group { row: base, chats: Vec::new(), first: t, last: t }));
                    groups.len() - 1
                }
            };
            let group = &mut groups[at].1;
            let count = group.row.get("count").and_then(Value::as_i64).unwrap_or(0) + 1;
            group.row.insert("count".into(), count.into());
            if !group.chats.contains(row.at("chat")) {
                group.chats.push(row.at("chat").clone());
            }
            group.last = group.last.max(t);
            if row.truthy("rule") {
                group.row.insert("rule".into(), true.into());
            }
            if row.truthy("costly") {
                group.row.insert("costly".into(), true.into());
            }
            if let Some(samples) = group.row.get_mut("samples").and_then(Value::as_array_mut)
                && samples.len() < 2
            {
                let sample = match row.at("text") {
                    Value::Null => format!(
                        "{}{}",
                        if row.truthy("tool") { format!("{}: ", crate::text::display(row.at("tool"))) } else { String::new() },
                        crate::text::display(row.at("error"))
                    ),
                    text => js::string(text),
                };
                samples.push(sample.into());
            }
        }
        let mut out: Vec<(i64, String, Value)> = groups
            .into_iter()
            .map(|(_, group)| {
                let mut row = group.row;
                row.insert("chats".into(), Value::Array(group.chats));
                row.insert("first".into(), time::iso(group.first as i64).into());
                let last = time::iso(group.last as i64);
                row.insert("last".into(), last.clone().into());
                (row.get("count").and_then(Value::as_i64).unwrap_or(0), last, Value::Object(row))
            })
            .collect();
        out.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        out.into_iter().map(|(_, _, row)| row).collect()
    }

    /// Marks the signals up to a time as reviewed, never going back.
    pub fn mark_reviewed(&self, bot: &str, through: i64) -> Result<Value> {
        let mut state = self.state(bot);
        let reviewed = state.at("reviewed").as_f64().unwrap_or(0.0).max(through as f64);
        state["reviewed"] = json::number(reviewed);
        self.save_state(bot, &state)?;
        Ok(json!({"reviewedThrough": time::iso(reviewed as i64)}))
    }

    // ── The marketplace plugin's data, brought in once ──

    /// Copies each bot's rows from the botkins-hill-climber plugin's ledger and signals into core, once.
    /// `known` says whether a bot is on this computer. Gives the rows copied.
    pub fn import_plugin(&self, known: &dyn Fn(&str) -> bool, now: i64) -> Result<usize> {
        let marker = self.root.join("plugin-imported.json");
        let base = self.data.join(".botkins-plugin-data");
        if marker.exists() || !base.exists() {
            return Ok(0);
        }
        let mut names: Vec<String> = fs::read_dir(&base)?
            .filter_map(|entry| entry.ok())
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| name.starts_with("botkins-hill-climber-"))
            .collect();
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let mut rows = 0;
        for name in names {
            let dir = base.join(&name);
            let plugin_state = read_text(&dir.join("state.json")).and_then(|text| serde_json::from_str::<Value>(&text).ok()).unwrap_or_else(|| json!({}));
            let mut by_bot: Vec<(String, Vec<Value>, Vec<Value>)> = Vec::new();
            let mut push = |bot: &str, ledger: bool, row: Option<Value>| {
                if !valid_bot(bot) || !known(bot) {
                    return;
                }
                let at = match by_bot.iter().position(|(seen, ..)| seen == bot) {
                    Some(at) => at,
                    None => {
                        by_bot.push((bot.to_owned(), Vec::new(), Vec::new()));
                        by_bot.len() - 1
                    }
                };
                if let Some(row) = row {
                    if ledger { by_bot[at].2.push(row) } else { by_bot[at].1.push(row) }
                }
            };
            for row in read_lines(&dir.join("signals.jsonl")) {
                if row.text("kind") == Some("session") || !row.at("t").as_f64().is_some_and(f64::is_finite) {
                    continue;
                }
                let mut made = row.clone();
                for key in ["text", "error"] {
                    if let Some(text) = row.text(key) {
                        made[key] = scrub(text).into();
                    }
                }
                made["key"] = pattern_key(&row).into();
                made["imported"] = true.into();
                push(row.text("bot").unwrap_or_default(), false, Some(made));
            }
            let ledger_rows = read_lines(&dir.join("ledger.jsonl"));
            let owners: Vec<(&str, &str)> =
                ledger_rows.iter().filter(|row| !row.truthy("of")).filter_map(|row| Some((row.text("id")?, row.text("bot")?))).collect();
            for row in &ledger_rows {
                let owner = if row.truthy("of") {
                    row.text("of").and_then(|of| owners.iter().rev().find(|(id, _)| *id == of)).map(|(_, bot)| *bot)
                } else {
                    row.text("bot")
                };
                let mut made = row.clone();
                made["imported"] = true.into();
                push(owner.unwrap_or_default(), true, Some(made));
            }
            for bot in plugin_state.object("turns").into_iter().flat_map(|turns| turns.keys()) {
                push(bot, false, None);
            }
            for (bot, signals, ledger) in by_bot {
                let dir_bot = self.dir(&bot)?;
                if !signals.is_empty() {
                    append_line(&dir_bot.join("signals.jsonl"), &format!("{}\n", signals.iter().map(js::stringify).collect::<Vec<_>>().join("\n")))?;
                }
                if !ledger.is_empty() {
                    append_line(&dir_bot.join("ledger.jsonl"), &format!("{}\n", ledger.iter().map(js::stringify).collect::<Vec<_>>().join("\n")))?;
                }
                let mut state = self.state(&bot);
                for (day, count) in plugin_state.at("turns").at(&bot).as_object().into_iter().flatten() {
                    let had = state.at("turns").at(day).as_f64().unwrap_or(0.0);
                    state["turns"][day.as_str()] = json::number(had + count.as_f64().unwrap_or(0.0));
                }
                if let Some(reviewed) = plugin_state.at("reviewed").at(&bot).as_f64().filter(|reviewed| *reviewed != 0.0) {
                    state["reviewed"] = json::number(state.at("reviewed").as_f64().unwrap_or(0.0).max(reviewed));
                }
                self.save_state(&bot, &state)?;
                rows += signals.len() + ledger.len();
            }
        }
        private_dir(&self.root)?;
        write_atomic(&marker, js::stringify(&json!({"at": time::iso(now), "rows": rows})).as_bytes())?;
        Ok(rows)
    }
}

/// The day of a time, as the turn counts are keyed.
pub fn day_key(t: i64) -> String {
    day_of(t)
}
