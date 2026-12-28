//! Which engine conversation belongs to which Botkins session: `sessions.json` of
//! `providers/sessions.mjs`.
//!
//! The file holds `{ [sessionId]: { ref, folder?, plan?, memberHome? } }`, as the JavaScript host
//! writes it, so a chat goes on when one host takes over from the other. The native loop also
//! stores prompt and tool fingerprints until the session is deleted. A damaged file only costs the link to older
//! conversations.

use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Mutex, MutexGuard},
};

use bk_base::{Json, Map, Value};

const PROMPTS: &str = "nativePrompts";
const TOOLS: &str = "nativeTools";

fn fingerprint(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

/// Keep valid receipts from older files, even when another entry is damaged.
fn clean_receipts(record: &mut Value) -> bool {
    let Some(record) = record.as_object_mut() else { return false };
    let mut changed = false;
    for field in [PROMPTS, TOOLS] {
        if let Some(values) = record.get_mut(field).and_then(Value::as_array_mut) {
            let before = values.len();
            let mut seen = HashSet::new();
            values.retain(|value| value.as_str().is_some_and(|digest| fingerprint(digest) && seen.insert(digest.to_owned())));
            changed |= before != values.len();
        } else {
            changed |= record.shift_remove(field).is_some();
        }
    }
    changed
}

struct Records {
    sessions: Map,
    dirty: bool,
}

pub struct SessionStore {
    file: Option<PathBuf>,
    records: Mutex<Records>,
}

impl SessionStore {
    /// Reads the records. Without a file they are kept in memory only.
    pub fn open(file: Option<PathBuf>) -> Self {
        let mut sessions = file
            .as_ref()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|value| if let Value::Object(map) = value { Some(map) } else { None })
            .unwrap_or_default();
        let mut dirty = false;
        for record in sessions.values_mut() {
            dirty |= clean_receipts(record);
        }
        Self { file, records: Mutex::new(Records { sessions, dirty }) }
    }

    fn records(&self) -> MutexGuard<'_, Records> {
        self.records.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn get(&self, session: &str) -> Option<Value> {
        self.records().sessions.get(session).cloned()
    }

    /// The engine's own id of the conversation.
    pub fn reference(&self, session: &str) -> Option<String> {
        self.records().sessions.get(session).and_then(|record| record.filled("ref")).map(str::to_owned)
    }

    /// Keep the lock through the rename so an older save can never replace a newer one.
    /// A failed save is retried on the next mutation, even one that repeats the same value.
    fn change(&self, edit: impl FnOnce(&mut Map) -> bool) -> bool {
        let mut records = self.records();
        let changed = edit(&mut records.sessions);
        if let Some(file) = &self.file
            && (changed || records.dirty)
        {
            let result = save(file, &records.sessions);
            records.dirty = result.is_err();
            if let Err(error) = result {
                tracing::warn!(%error, "could not save the session records");
            }
        }
        !records.dirty || self.file.is_none()
    }

    /// The native summary is scoped to a verified history prefix by its caller.
    pub(crate) fn checkpoint(&self, session: &str) -> Option<Value> {
        self.records().sessions.get(session)?.get("nativeCheckpoint").cloned()
    }

    pub(crate) fn save_checkpoint(&self, session: &str, value: Value) -> bool {
        self.change(|sessions| {
            let record = object(sessions, session);
            if record.get("nativeCheckpoint") == Some(&value) {
                return false;
            }
            record.insert("nativeCheckpoint".into(), value);
            true
        })
    }

    pub fn set(&self, session: &str, mut record: Value) {
        clean_receipts(&mut record);
        self.change(|records| {
            if records.get(session) == Some(&record) {
                return false;
            }
            records.insert(session.to_owned(), record);
            true
        });
    }

    /// Changes one record in place, if there is one.
    pub fn update(&self, session: &str, change: impl FnOnce(&mut Value)) {
        self.change(|records| {
            let Some(record) = records.get_mut(session) else { return false };
            let before = record.clone();
            change(record);
            clean_receipts(record);
            *record != before
        });
    }

    /// Change just these fields, preserving any plan, reference or receipts saved meanwhile.
    pub(crate) fn set_fields<const N: usize>(&self, session: &str, fields: [(&str, Value); N]) {
        if fields.is_empty() {
            return;
        }
        self.change(|records| {
            let record = object(records, session);
            let mut changed = false;
            for (name, value) in fields {
                if record.get(name) != Some(&value) {
                    record.insert(name.into(), value);
                    changed = true;
                }
            }
            changed
        });
    }

    /// Forget the fields and remove the record only if nothing else remains.
    pub(crate) fn remove_fields(&self, session: &str, fields: &[&str]) {
        self.change(|records| {
            let Some(record) = records.get_mut(session).and_then(Value::as_object_mut) else { return false };
            let before = record.len();
            for field in fields {
                record.shift_remove(*field);
            }
            if record.is_empty() {
                records.shift_remove(session);
                return true;
            }
            before != record.len()
        });
    }

    pub(crate) fn receipts(&self, session: &str) -> HashSet<String> {
        self.read_receipts(session, PROMPTS)
    }

    pub(crate) fn tool_receipts(&self, session: &str) -> HashSet<String> {
        self.read_receipts(session, TOOLS)
    }

    fn read_receipts(&self, session: &str, field: &str) -> HashSet<String> {
        let records = self.records();
        let Some(values) = records.sessions.get(session).and_then(|record| record[field].as_array()) else { return HashSet::new() };
        values.iter().filter_map(Value::as_str).filter(|text| fingerprint(text)).map(str::to_owned).collect()
    }

    /// Record the completed turn with one save. The two lists keep their original format
    /// and include all turns, since the store cannot tell when history has been compacted.
    pub(crate) fn append_turn_receipts(&self, session: &str, prompt: String, tools: Option<String>, steers: Vec<String>) {
        if !fingerprint(&prompt) || tools.as_deref().is_some_and(|digest| !fingerprint(digest)) || steers.iter().any(|value| !fingerprint(value)) {
            return;
        }
        self.change(|records| {
            let record = object(records, session);
            let mut prompt_changed = append(record, PROMPTS, prompt);
            for steer in steers {
                prompt_changed |= append(record, PROMPTS, steer);
            }
            let tools_changed = tools.is_some_and(|digest| append(record, TOOLS, digest));
            prompt_changed || tools_changed
        });
    }

    pub fn delete(&self, session: &str) {
        self.change(|records| records.shift_remove(session).is_some());
    }
}

/// Keep the first occurrence in its original place, including when retrying a save.
fn append(record: &mut Map, field: &str, digest: String) -> bool {
    let Some(values) = record.get_mut(field).and_then(Value::as_array_mut) else {
        record.insert(field.into(), Value::Array(vec![Value::String(digest)]));
        return true;
    };
    if values.iter().any(|value| value == &digest) {
        return false;
    }
    values.push(Value::String(digest));
    true
}

fn save(file: &std::path::Path, records: &Map) -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut temporary = file.as_os_str().to_owned();
    temporary.push(".tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&temporary)?, &serde_json::to_vec(records)?)?;
    std::fs::rename(&temporary, file)
}

fn object<'a>(records: &'a mut Map, session: &str) -> &'a mut Map {
    let value = records.entry(session).or_insert_with(|| Value::Object(Map::new()));
    if !value.is_object() {
        *value = Value::Object(Map::new());
    }
    value.as_object_mut().expect("session record is an object")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn digest(n: usize) -> String {
        format!("{n:064x}")
    }

    #[test]
    fn older_prompt_and_tool_receipts_survive_long_chats_and_restarts() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("sessions.json");
        let store = SessionStore::open(Some(file.clone()));
        for n in 0..72 {
            store.append_turn_receipts("x", digest(n), Some(digest(100 + n)), Vec::new());
        }
        store.append_turn_receipts("x", digest(0), Some(digest(100)), Vec::new());
        store.append_turn_receipts("x", digest(72), None, Vec::new());
        let again = SessionStore::open(Some(file));
        let record = again.get("x").unwrap();
        assert_eq!(record["nativePrompts"], json!((0..73).map(digest).collect::<Vec<_>>()));
        assert_eq!(record["nativeTools"], json!((100..172).map(digest).collect::<Vec<_>>()));
        assert_eq!(again.receipts("x"), (0..73).map(digest).collect::<HashSet<_>>());
        assert_eq!(again.tool_receipts("x"), (100..172).map(digest).collect::<HashSet<_>>());
        assert!(again.receipts("other").is_empty());
    }

    #[test]
    fn malformed_receipts_cannot_partially_commit_a_turn_or_displace_valid_older_digests() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("sessions.json");
        let old = json!({"x":{"ref":"legacy", "nativePrompts":[digest(1), null, "private prompt", digest(1)], "nativeTools":"private result"}});
        std::fs::write(&file, serde_json::to_vec(&old).unwrap()).unwrap();
        let store = SessionStore::open(Some(file.clone()));
        assert_eq!(store.receipts("x"), HashSet::from([digest(1)]));
        assert!(store.tool_receipts("x").is_empty());
        store.append_turn_receipts("x", "private prompt".into(), Some(digest(2)), Vec::new());
        store.append_turn_receipts("x", digest(3), Some("z".repeat(64)), Vec::new());
        store.append_turn_receipts("x", digest(5), Some(digest(6)), vec![digest(7), "private correction".into()]);
        assert_eq!(store.get("x").unwrap(), json!({"ref":"legacy", "nativePrompts":[digest(1)]}));
        store.append_turn_receipts("x", digest(1), Some(digest(4)), vec![digest(8), digest(9), digest(8)]);
        let saved: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(saved, json!({"x":{"ref":"legacy", "nativePrompts":[digest(1),digest(8),digest(9)], "nativeTools":[digest(4)]}}));
    }

    #[test]
    fn concurrent_receipts_plan_and_reference_cleanup_survive_restart_together() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("sessions.json");
        let store = SessionStore::open(Some(file.clone()));
        store.set("x", json!({"ref":"old", "heard":5}));
        std::thread::scope(|threads| {
            threads.spawn(|| store.remove_fields("x", &["ref", "heard"]));
            threads.spawn(|| store.set_fields("x", [("folder", json!("/work")), ("plan", json!({"rows":[]}))]));
            for n in 0..4 {
                let store = &store;
                threads.spawn(move || store.append_turn_receipts("x", digest(n), Some(digest(n + 10)), Vec::new()));
            }
        });
        let again = SessionStore::open(Some(file.clone()));
        assert_eq!(again.receipts("x"), (0..4).map(digest).collect::<HashSet<_>>());
        assert_eq!(again.tool_receipts("x"), (10..14).map(digest).collect::<HashSet<_>>());
        let record = again.get("x").unwrap();
        let tools = record["nativeTools"].as_array().unwrap();
        for (index, prompt) in record["nativePrompts"].as_array().unwrap().iter().enumerate() {
            let n = (0..4).find(|n| prompt == &digest(*n)).unwrap();
            assert_eq!(tools[index], digest(n + 10));
        }
        assert_eq!(record["folder"], "/work");
        assert_eq!(record["plan"], json!({"rows":[]}));
        assert!(record.get("ref").is_none() && record.get("heard").is_none());
        again.delete("x");
        assert!(SessionStore::open(Some(file)).get("x").is_none());
    }

    #[test]
    fn unchanged_updates_skip_the_write_but_retry_a_failed_save() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("sessions.json");
        let store = SessionStore::open(Some(file.clone()));
        // Keep the first rename from succeeding, then repeat the same receipt.
        std::fs::create_dir(&file).unwrap();
        store.append_turn_receipts("x", digest(1), Some(digest(2)), Vec::new());
        std::fs::remove_dir(&file).unwrap();
        store.append_turn_receipts("x", digest(1), Some(digest(2)), Vec::new());
        let again = SessionStore::open(Some(file.clone()));
        assert_eq!(again.receipts("x"), HashSet::from([digest(1)]));
        assert_eq!(again.tool_receipts("x"), HashSet::from([digest(2)]));
        store.set_fields("x", [("ref", json!("ref"))]);
        // An old timestamp distinguishes a replacement even on coarse filesystems.
        let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(old).unwrap();
        let saved = std::fs::metadata(&file).unwrap().modified().unwrap();
        store.set("x", store.get("x").unwrap());
        store.update("x", |r| r["ref"] = json!("ref"));
        store.set_fields("x", [("ref", json!("ref"))]);
        store.remove_fields("x", &["absent"]);
        store.append_turn_receipts("x", digest(1), Some(digest(2)), Vec::new());
        assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), saved);
    }

    #[test]
    fn records_survive_a_restart_in_the_format_the_javascript_host_writes() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("sessions.json");
        std::fs::write(&file, r#"{"chat-1":{"ref":"ses_1","memberHome":true}}"#).unwrap();
        let store = SessionStore::open(Some(file.clone()));
        assert_eq!(store.reference("chat-1").as_deref(), Some("ses_1"));
        store.set("chat-2", json!({"folder": "/work", "plan": {"rows": [], "dependencies": []}}));
        store.update("chat-1", |record| {
            if let Value::Object(map) = record {
                map.shift_remove("memberHome");
            }
        });
        let again = SessionStore::open(Some(file.clone()));
        assert_eq!(again.get("chat-2").unwrap()["folder"], "/work");
        assert_eq!(again.get("chat-1").unwrap(), json!({"ref": "ses_1"}));
        again.delete("chat-1");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"chat-2":{"folder":"/work","plan":{"rows":[],"dependencies":[]}}}"#);
    }

    #[test]
    fn a_damaged_file_starts_afresh() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("sessions.json");
        std::fs::write(&file, "[1,2").unwrap();
        assert!(SessionStore::open(Some(file)).get("x").is_none());
    }
}
