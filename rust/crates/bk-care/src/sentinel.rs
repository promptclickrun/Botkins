//! Sentinel: a slow, read-only pass over the workspace that writes alerts to `<dir>/issues.jsonl`
//! (sentinel.mjs).
//!
//! It never writes workspace.db: the database is opened read-only (so the WAL the running
//! workspace writes stays visible). Each pass first fingerprints workspace.db, its WAL and the
//! JSONL logs it tails as `ino:size:mtimeMs`, and stops there when nothing changed. Finished runs
//! are read after a high-water mark (`finished_at`); JSONL logs are read from a byte cursor
//! `{ ino, offset, hwm }` that starts over when the file is replaced or shrinks.
//!
//! Detectors, from what the workspace records:
//!   retryLoop  three or more failed steps of one run with the same tool and the same (redacted) input
//!   cost       a run that cost more than $5
//!   queueWait  a person's message that waited more than 300 s before its run started
//!   toolError  a failed step or MCP call, classed harness / external / shell
//!   turnStop   a run that ended failed, interrupted or timed out (a person's Stop is not an alert)
//! Alerts are deduplicated by detector and signature (per run for run alerts; tool and redacted
//! error for toolError, so one recurring failure is one alert); each is one appended line.
//!
//! JavaScript runs the pass in a worker thread so the event loop stays free; here it is a
//! blocking task, which is the same thing for the runtime.

use std::{
    collections::HashSet,
    fs::OpenOptions,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Json, JsonMut, Map, Result, Value, js, json::number, now_ms};
use bk_models::usage::run_cost;
use bk_state::{Doc, Run};
use fancy_regex::{Captures, Regex};
use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::task::JoinHandle;

use crate::files;

pub const DETECTORS: [&str; 5] = ["retryLoop", "cost", "queueWait", "toolError", "turnStop"];
/// The thresholds of the detectors.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub retries: usize,
    pub cost_usd: f64,
    pub queue_wait_ms: i64,
}

impl Default for Limits {
    fn default() -> Self {
        Self { retries: 3, cost_usd: 5.0, queue_wait_ms: 300_000 }
    }
}

const INTERVAL: Duration = Duration::from_secs(5 * 60);
const FIRST_PASS: Duration = Duration::from_secs(30);
const MAX_SEEN: usize = 5000;
const MAX_READ: u64 = 4 * 1024 * 1024;
/// A first pass looks back this far, not over all history.
const FIRST_LOOKBACK_MS: i64 = 24 * 60 * 60_000;

/// A stat fingerprint `ino:size:mtimeMs`, or "" when the file is missing.
pub fn fingerprint(file: &Path) -> String {
    let Ok(meta) = bk_base::os::stat(file) else { return String::new() };
    let mtime = meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |since| since.as_secs_f64() * 1000.0);
    format!("{}:{}:{}", bk_base::os::MetadataExt::ino(&meta), meta.len(), js::number(mtime))
}

const WORD: &str = "[0-9A-Za-z_]";
/// JavaScript's `\b`: ASCII words only.
static BOUNDARY: LazyLock<String> = LazyLock::new(|| format!("(?:(?<={WORD})(?!{WORD})|(?<!{WORD})(?={WORD}))"));

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("a fixed pattern")
}

static URL: LazyLock<Regex> = LazyLock::new(|| pattern(r#"(?<![A-Za-z0-9+.-])[A-Za-z0-9+.-]+://[^\s"'<>)]+"#));
static EMAIL: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?<![0-9A-Za-z_.+-])[0-9A-Za-z_.+-]+@[0-9A-Za-z_-]+(?:\.[0-9A-Za-z_-]+)+"));
static PATH: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"(?:~|{b}[A-Za-z]:)?(?:[\\/][0-9A-Za-z_.@-]+){{2,}}[\\/]?", b = *BOUNDARY)));
static UUID: LazyLock<Regex> =
    LazyLock::new(|| pattern(&format!(r"{b}[0-9a-fA-F]{{8}}-[0-9a-fA-F]{{4}}-[0-9a-fA-F]{{4}}-[0-9a-fA-F]{{4}}-[0-9a-fA-F]{{12}}{b}", b = *BOUNDARY)));
static TOKEN: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"{b}[A-Za-z0-9_-]{{12,}}{b}", b = *BOUNDARY)));
static HEX: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"{b}[0-9a-fA-F]{{12,}}{b}", b = *BOUNDARY)));
static NUMBER: LazyLock<Regex> = LazyLock::new(|| pattern(r"[+-]?[0-9]+(?:\.[0-9]+)?"));

fn replace(re: &Regex, text: &str, with: &str) -> String {
    re.replace_all(text, with).into_owned()
}

/// Text with URLs, emails, paths, ids and numbers replaced, so two runs of one problem match.
pub fn redact(text: &str) -> String {
    // A tool input can contain a very long token. Match only at the start of a possible URL or email, never at every suffix.
    let text = replace(&URL, text, "<url>");
    let text = replace(&EMAIL, &text, "<email>");
    let text = replace(&PATH, &text, "<path>");
    let text = replace(&UUID, &text, "<id>");
    let text = TOKEN
        .replace_all(&text, |found: &Captures| {
            let token = &found[0];
            if token.bytes().any(|byte| byte.is_ascii_digit()) && token.bytes().any(|byte| byte.is_ascii_alphabetic()) {
                "<id>".to_owned()
            } else {
                token.to_owned()
            }
        })
        .into_owned();
    let text = replace(&HEX, &text, "<id>");
    replace(&NUMBER, &text, "<n>")
}

/// A short stable name for a problem: the redacted parts hashed.
pub fn signature(parts: &[&str]) -> String {
    let joined = parts.iter().map(|part| redact(part)).collect::<Vec<_>>().join("\u{0}");
    let digest = Sha256::digest(joined.as_bytes());
    digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

static SHELL: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)^(bash|shell|sh|exec|run_command|terminal|node_exec|powershell|write_bash|read_bash)$").expect("a fixed pattern"));
static EXTERNAL: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"(?i)__|^(composio|browser_|web_|fetch|http|mcp)").expect("a fixed pattern"));
static HARNESS_TEXT: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)interrupted before a result|no longer running|session [^\n\r\u{2028}\u{2029}]*not found|harness").expect("a fixed pattern")
});

/// Which side a failed tool belongs to: "shell", "harness" or "external".
pub fn tool_class(name: &str, output: &str) -> &'static str {
    if SHELL.is_match(name) {
        "shell"
    } else if HARNESS_TEXT.is_match(output) {
        "harness"
    } else if EXTERNAL.is_match(name) {
        "external"
    } else {
        "harness"
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Cursor {
    ino: u64,
    offset: u64,
    hwm: i64,
}

#[derive(Clone, Debug)]
struct SavedState {
    prints: Map,
    run_hwm: i64,
    cursors: Vec<(String, Cursor)>,
    seen: Vec<String>,
}

/// What the sentinel has done so far.
#[derive(Clone, Debug, Default)]
pub struct Stats {
    pub passes: u64,
    pub skipped: u64,
    pub alerts: u64,
    pub last_pass: Option<i64>,
    pub last_error: Option<String>,
}

/// What a pass found.
#[derive(Clone, Debug, Default)]
pub struct Pass {
    pub skipped: bool,
    pub alerts: Vec<Value>,
}

pub struct Sentinel {
    data_dir: PathBuf,
    dir: PathBuf,
    logs: Option<Vec<PathBuf>>,
    limits: Limits,
    stats: Mutex<Stats>,
    running: Mutex<bool>,
    timers: Mutex<Vec<JoinHandle<()>>>,
}

impl Sentinel {
    /// `data_dir` is the workspace's folder (workspace.db is read from there); the sentinel's own
    /// files go in `<data_dir>/sentinel`. `logs` names the JSONL files to tail (the MCP span files
    /// under `<data_dir>/spans` when not given).
    pub fn new(data_dir: &Path, logs: Option<Vec<PathBuf>>, limits: Limits) -> Arc<Self> {
        Arc::new(Self {
            data_dir: data_dir.to_owned(),
            dir: data_dir.join("sentinel"),
            logs,
            limits,
            stats: Mutex::default(),
            running: Mutex::new(false),
            timers: Mutex::default(),
        })
    }

    pub fn issues_file(&self) -> PathBuf {
        self.dir.join("issues.jsonl")
    }

    fn list_logs(&self) -> Vec<PathBuf> {
        if let Some(logs) = &self.logs {
            return logs.clone();
        }
        let spans = self.data_dir.join("spans");
        let Ok(names) = std::fs::read_dir(&spans) else { return Vec::new() };
        let mut names: Vec<String> = names
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("mcp-spans-") && name.ends_with(".jsonl"))
            .collect();
        names.sort();
        let from = names.len().saturating_sub(3);
        names[from..].iter().map(|name| spans.join(name)).collect()
    }

    fn load(&self, now: i64) -> SavedState {
        let fresh = || SavedState { prints: Map::new(), run_hwm: now - FIRST_LOOKBACK_MS, cursors: Vec::new(), seen: Vec::new() };
        let Ok(data) = std::fs::read_to_string(self.dir.join("state.json")).map_err(drop).and_then(|text| serde_json::from_str::<Value>(&text).map_err(drop))
        else {
            return fresh();
        };
        if !data.is_object() {
            return fresh();
        }
        let cursors = data
            .object("cursors")
            .map(|map| {
                map.iter()
                    .map(|(file, cursor)| {
                        (
                            file.clone(),
                            Cursor {
                                ino: cursor.whole("ino").unwrap_or(0) as u64,
                                offset: cursor.whole("offset").unwrap_or(0) as u64,
                                hwm: cursor.whole("hwm").unwrap_or(0),
                            },
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        SavedState {
            prints: data.object("prints").cloned().unwrap_or_default(),
            run_hwm: js::to_number(data.at("runHwm")).clamp(0.0, 9e15) as i64,
            cursors,
            seen: data.list("seen").iter().filter_map(|key| key.as_str().map(str::to_owned)).collect(),
        }
    }

    fn save(&self, state: &SavedState) -> Result<()> {
        files::private_dir(&self.dir)?;
        let cursors: Map =
            state.cursors.iter().map(|(file, cursor)| (file.clone(), json!({"ino": cursor.ino, "offset": cursor.offset, "hwm": cursor.hwm}))).collect();
        let text = js::stringify(&json!({"prints": state.prints, "runHwm": state.run_hwm, "cursors": cursors, "seen": state.seen}));
        files::write_atomic(&self.dir.join("state.json"), text.as_bytes())
    }

    /// One pass. Says when nothing changed.
    pub fn scan(&self, now: i64) -> Result<Pass> {
        let db_file = self.data_dir.join("workspace.db");
        let mut state = self.load(now);
        let files = self.list_logs();
        let mut prints = Map::new();
        prints.insert("db".into(), Value::String(fingerprint(&db_file)));
        let mut wal = db_file.clone().into_os_string();
        wal.push("-wal");
        prints.insert("wal".into(), Value::String(fingerprint(Path::new(&wal))));
        for file in &files {
            prints.insert(file.to_string_lossy().into_owned(), Value::String(fingerprint(file)));
        }
        self.stats.lock().last_pass = Some(now);
        if Value::Object(prints.clone()) == Value::Object(state.prints.clone()) {
            self.stats.lock().skipped += 1;
            return Ok(Pass { skipped: true, alerts: Vec::new() });
        }
        self.stats.lock().passes += 1;
        let mut out = Vec::new();
        let mut seen: HashSet<String> = state.seen.iter().cloned().collect();
        self.scan_db(&db_file, &mut state, &mut out, &mut seen)?;
        for file in &files {
            Self::tail(file, &mut state, &mut out, &mut seen);
        }
        let names: Vec<String> = files.iter().map(|file| file.to_string_lossy().into_owned()).collect();
        state.cursors.retain(|(name, _)| names.contains(name));
        if state.seen.len() > MAX_SEEN {
            let extra = state.seen.len() - MAX_SEEN;
            state.seen.drain(..extra);
        }
        if !out.is_empty() {
            files::private_dir(&self.dir)?;
            let mut options = OpenOptions::new();
            options.create(true).append(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut issues = options.open(self.issues_file())?;
            for alert in &out {
                let mut line = Map::new();
                line.put("seen", now);
                if let Value::Object(fields) = alert {
                    line.extend(fields.clone());
                }
                issues.write_all((js::stringify(&Value::Object(line)) + "\n").as_bytes())?;
            }
        }
        self.stats.lock().alerts += out.len() as u64;
        state.prints = prints;
        self.save(&state)?;
        Ok(Pass { skipped: false, alerts: out })
    }

    fn emit(out: &mut Vec<Value>, seen: &mut HashSet<String>, state: &mut SavedState, alert: Value) {
        let key = format!("{}:{}", alert.text("detector").unwrap_or_default(), alert.text("sig").unwrap_or_default());
        if !seen.insert(key.clone()) {
            return;
        }
        state.seen.push(key);
        out.push(alert);
    }

    fn scan_db(&self, db_file: &Path, state: &mut SavedState, out: &mut Vec<Value>, seen: &mut HashSet<String>) -> Result<()> {
        if !db_file.exists() {
            return Ok(());
        }
        let db = Connection::open_with_flags(db_file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .map_err(|error| bk_base::Error::system(error.to_string()))?;
        let broken = |error: rusqlite::Error| bk_base::Error::system(error.to_string());
        let mut runs = db
            .prepare("SELECT finished_at, data FROM runs WHERE finished_at IS NOT NULL AND finished_at > ?1 ORDER BY finished_at LIMIT 2000")
            .map_err(broken)?;
        let mut steps = db
            .prepare("SELECT name, input, substr(output, 1, 400) AS output FROM run_steps WHERE run_id = ?1 AND status = 'Failed' ORDER BY seq")
            .map_err(broken)?;
        let mut asked = db.prepare("SELECT MIN(created_at) AS at FROM messages WHERE run_id = ?1 AND role = 'user'").map_err(broken)?;
        let rows: Vec<(i64, String)> = runs
            .query_map([state.run_hwm], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))
            .map_err(broken)?
            .filter_map(std::result::Result::ok)
            .collect();
        for (at, data) in rows {
            let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&data) else { continue };
            let run = Run::from_map(map.clone());
            let raw = Value::Object(map);
            let id = raw.text("id").unwrap_or_default().to_owned();
            let base = |detector: &str, sig: &str| -> Map {
                let mut alert = Map::new();
                alert.put("at", at);
                alert.insert("runId".into(), raw.at("id").clone());
                alert.insert("chatId".into(), raw.at("chatId").clone());
                alert.put("detector", detector);
                alert.put("sig", sig);
                alert
            };
            if let Some(cost) = run_cost(&run).filter(|cost| *cost > self.limits.cost_usd) {
                let mut alert = base("cost", &id);
                alert.put("costUsd", number((cost * 100.0).round() / 100.0));
                alert.insert("model".into(), raw.at("usage").at("model").clone());
                Self::emit(out, seen, state, Value::Object(alert));
            }
            if matches!(raw.text("ending"), Some("failed" | "interrupted" | "timed-out")) {
                let detail = if raw.at("detail").is_null() { String::new() } else { js::string(raw.at("detail")) };
                let ending = raw.text("ending").unwrap_or_default();
                let mut alert = base("turnStop", &id);
                alert.put("ending", ending);
                alert.put("reason", js::head(&redact(&detail), 200));
                alert.put("group", signature(&[ending, &detail]));
                Self::emit(out, seen, state, Value::Object(alert));
            }
            let first: Option<i64> = asked.query_row([&id], |row| row.get::<_, Option<i64>>(0)).ok().flatten();
            if let (Some(first), Some(time)) = (first, raw.number("time").filter(|time| time.is_finite()))
                && time - first as f64 > self.limits.queue_wait_ms as f64
            {
                let mut alert = base("queueWait", &id);
                alert.put("waitS", number(js::round((time - first as f64) / 1000.0)));
                Self::emit(out, seen, state, Value::Object(alert));
            }
            let mut groups: Vec<(String, String, usize)> = Vec::new();
            let failed: Vec<(String, Option<String>, Option<String>)> = steps
                .query_map([&id], |row| {
                    Ok((row.get::<_, Option<String>>(0)?.unwrap_or_default(), row.get::<_, Option<String>>(1)?, row.get::<_, Option<String>>(2)?))
                })
                .map_err(broken)?
                .filter_map(std::result::Result::ok)
                .collect();
            for (name, input, output) in failed {
                let sig = signature(&[&name, input.as_deref().unwrap_or("")]);
                match groups.iter_mut().find(|group| group.0 == sig) {
                    Some(group) => group.2 += 1,
                    None => groups.push((sig, name.clone(), 1)),
                }
                let output = output.unwrap_or_default();
                let mut alert = base("toolError", &signature(&[&name, &output]));
                alert.put("kind", tool_class(&name, &output));
                alert.put("tool", name.as_str());
                alert.put("error", js::head(&redact(&output), 200));
                Self::emit(out, seen, state, Value::Object(alert));
            }
            for (sig, tool, attempts) in groups {
                if attempts >= self.limits.retries {
                    let mut alert = base("retryLoop", &format!("{id}:{sig}"));
                    alert.put("tool", tool);
                    alert.put("attempts", attempts);
                    Self::emit(out, seen, state, Value::Object(alert));
                }
            }
            state.run_hwm = state.run_hwm.max(at);
        }
        Ok(())
    }

    fn tail(file: &Path, state: &mut SavedState, out: &mut Vec<Value>, seen: &mut HashSet<String>) {
        let Ok(meta) = bk_base::os::stat(file) else { return };
        let name = file.to_string_lossy().into_owned();
        let ino = bk_base::os::MetadataExt::ino(&meta);
        let mut cursor = state
            .cursors
            .iter()
            .find(|(held, _)| *held == name)
            .map(|(_, cursor)| cursor.clone())
            .filter(|cursor| cursor.ino == ino && meta.len() >= cursor.offset)
            .unwrap_or(Cursor { ino, offset: 0, hwm: 0 });
        if meta.len() > cursor.offset {
            let length = (meta.len() - cursor.offset).min(MAX_READ);
            let mut buffer = vec![0u8; length as usize];
            let read = std::fs::File::open(file).and_then(|mut handle| {
                handle.seek(SeekFrom::Start(cursor.offset))?;
                handle.read_exact(&mut buffer)
            });
            if read.is_ok() {
                let text = String::from_utf8_lossy(&buffer).into_owned();
                if let Some(end) = text.rfind('\n') {
                    for line in text[..end].split('\n') {
                        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
                        let stamp = ["start", "time", "at"].iter().map(|key| entry.at(key)).find(|value| !value.is_null()).map_or(0.0, js::to_number);
                        let at = if stamp.is_finite() && stamp != 0.0 { stamp as i64 } else { 0 };
                        if at < cursor.hwm {
                            continue;
                        }
                        cursor.hwm = cursor.hwm.max(at);
                        if entry.no("ok") && bk_base::json::truthy(entry.at("tool")) {
                            let server = if entry.at("server").is_null() { String::new() } else { js::string(entry.at("server")) };
                            let tool = js::string(entry.at("tool"));
                            let alert = json!({
                                "at": at, "runId": if entry.at("turn").is_null() { Value::Null } else { entry.at("turn").clone() }, "detector": "toolError",
                                "sig": signature(&["mcp", &server, &tool]), "kind": "external", "tool": tool, "server": server,
                            });
                            Self::emit(out, seen, state, alert);
                        }
                    }
                    cursor.offset += text[..=end].len() as u64;
                }
            }
        }
        match state.cursors.iter_mut().find(|(held, _)| *held == name) {
            Some(held) => held.1 = cursor,
            None => state.cursors.push((name, cursor)),
        }
    }

    /// What `botkins doctor` shows of the sentinel.
    pub fn status(&self) -> Value {
        let stats = self.stats.lock().clone();
        json!({"passes": stats.passes, "skipped": stats.skipped, "alerts": stats.alerts, "lastPass": stats.last_pass, "lastError": stats.last_error, "detectors": DETECTORS, "issues": self.issues_file().to_string_lossy()})
    }

    /// One pass on a blocking task, unless one is under way.
    pub fn schedule_scan(self: &Arc<Self>) {
        {
            let mut running = self.running.lock();
            if *running {
                return;
            }
            *running = true;
        }
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let result = this.scan(now_ms());
            *this.running.lock() = false;
            let mut stats = this.stats.lock();
            match result {
                Ok(_) => stats.last_error = None,
                Err(error) => stats.last_error = Some(js::head(error.message(), 200).to_owned()),
            }
        });
    }

    /// Starts the passes: one soon, and one every five minutes.
    pub fn start(self: &Arc<Self>) {
        let mut timers = self.timers.lock();
        if !timers.is_empty() {
            return;
        }
        let this = self.clone();
        timers.push(tokio::spawn(async move {
            tokio::time::sleep(FIRST_PASS).await;
            this.schedule_scan();
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + INTERVAL - FIRST_PASS, INTERVAL);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                this.schedule_scan();
            }
        }));
    }

    pub fn stop(&self) {
        for timer in self.timers.lock().drain(..) {
            timer.abort();
        }
    }
}
