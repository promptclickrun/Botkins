//! A metadata-only log of what channels decided: connection, sender id, conversation, decision and
//! reply size. Message bodies and secrets are NEVER logged.
//!
//! Follows desktop/desktop/channels/audit.mjs. The file is `channel-audit.jsonl`, one entry a line.

use std::{
    fs,
    io::Write as _,
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Json, Map, Value, now_ms};
use parking_lot::Mutex;

use crate::security::scrub_secrets;

const MAX_MEMORY_ENTRIES: usize = 500;
const MAX_DISK_LINES: usize = 2000;

/// What one entry is about. A field that is empty is left out of the entry.
#[derive(Clone, Debug, Default)]
pub struct Record<'a> {
    pub connection_id: &'a str,
    pub kind: &'a str,
    pub sender_id: &'a str,
    pub conversation_id: &'a str,
    pub thread_id: &'a str,
    pub decision: &'a str,
    pub reason: &'a str,
    pub turn_id: &'a str,
    pub reply_parts: Option<f64>,
}

type Secrets = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

/// The account's own message. Up to 0.18.8 each one was recorded, and the apps showed it as blocked.
fn is_own_message(entry: &Value) -> bool {
    entry.text("decision") == Some("ignored_bot") && entry.text("reason") == Some("self_message")
}

/// The audit log, in memory and on disk.
pub struct ChannelAudit {
    file: Option<PathBuf>,
    secrets: Secrets,
    entries: Mutex<Vec<Value>>,
}

/// `String(v).replace(control characters, "").slice(0, max)`, without the secrets.
fn clean(value: &str, max: usize, secrets: &[String]) -> String {
    let stripped: String = value.chars().filter(|c| !(*c <= '\u{1f}' || *c == '\u{7f}')).collect();
    scrub_secrets(bk_base::js::head(&stripped, max), secrets)
}

impl ChannelAudit {
    /// Opens the log in `dir` (none keeps it in memory only), reading the last entries.
    pub fn new(dir: Option<&Path>, secrets: Secrets) -> Self {
        let file = dir.map(|dir| dir.join("channel-audit.jsonl"));
        let audit = Self { file, secrets, entries: Mutex::new(Vec::new()) };
        audit.load();
        audit
    }

    fn load(&self) {
        let Some(file) = self.file.as_ref().filter(|file| file.exists()) else { return };
        let Ok(raw) = fs::read_to_string(file) else { return };
        // Newest first, so that the entries left out here take none of the places.
        let mut entries: Vec<Value> = raw
            .split('\n')
            .rev()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|value| (value.is_object() || value.is_array()) && !is_own_message(value))
            .take(MAX_MEMORY_ENTRIES)
            .collect();
        entries.reverse();
        *self.entries.lock() = entries;
    }

    /// Appends one metadata-only entry and gives it back.
    pub fn record(&self, record: Record<'_>) -> Value {
        let secrets = (self.secrets)();
        let mut entry = Map::new();
        entry.insert("time".into(), now_ms().into());
        entry.insert("connectionId".into(), clean(record.connection_id, 80, &secrets).into());
        entry.insert("kind".into(), clean(record.kind, 32, &secrets).into());
        for (key, value, max) in [("senderId", record.sender_id, 160), ("conversationId", record.conversation_id, 200), ("threadId", record.thread_id, 200)] {
            if !value.is_empty() {
                entry.insert(key.into(), clean(value, max, &secrets).into());
            }
        }
        entry.insert("decision".into(), clean(record.decision, 48, &secrets).into());
        for (key, value, max) in [("reason", record.reason, 160), ("turnId", record.turn_id, 80)] {
            if !value.is_empty() {
                entry.insert(key.into(), clean(value, max, &secrets).into());
            }
        }
        if let Some(parts) = record.reply_parts.filter(|parts| parts.is_finite()) {
            entry.insert("replyParts".into(), bk_base::json::number(parts));
        }
        let entry = Value::Object(entry);
        {
            let mut entries = self.entries.lock();
            entries.push(entry.clone());
            if entries.len() > MAX_MEMORY_ENTRIES {
                let extra = entries.len() - MAX_MEMORY_ENTRIES;
                entries.drain(..extra);
            }
        }
        if let Some(file) = &self.file {
            // Best effort: a log that can't be written must not stop a message.
            let _ = self.append(file, &entry);
        }
        entry
    }

    fn append(&self, file: &Path, entry: &Value) -> std::io::Result<()> {
        if let Some(parent) = file.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut options = fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut out = options.open(file)?;
        out.write_all(format!("{}\n", bk_base::js::stringify(entry)).as_bytes())?;
        self.trim_if_needed(file);
        Ok(())
    }

    fn trim_if_needed(&self, file: &Path) {
        let Ok(raw) = fs::read_to_string(file) else { return };
        let lines: Vec<&str> = raw.split('\n').filter(|line| !line.is_empty()).collect();
        if lines.len() > MAX_DISK_LINES {
            let kept = lines[lines.len() - MAX_MEMORY_ENTRIES..].join("\n") + "\n";
            let _ = write_private(file, &kept);
        }
    }

    /// The newest entries first: those of one connection, or all, at most `limit` (1 to 500).
    pub fn list(&self, connection_id: Option<&str>, limit: &Value) -> Vec<Value> {
        let asked = bk_base::js::to_number(limit);
        let cap = if asked.is_nan() || asked == 0.0 { 100.0 } else { asked }.clamp(1.0, 500.0) as usize;
        let entries = self.entries.lock();
        let matching: Vec<&Value> = entries.iter().filter(|entry| connection_id.is_none_or(|id| entry.text("connectionId") == Some(id))).collect();
        matching[matching.len().saturating_sub(cap)..].iter().rev().map(|entry| (*entry).clone()).collect()
    }
}

fn write_private(file: &Path, text: &str) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(file)?.write_all(text.as_bytes())
}
