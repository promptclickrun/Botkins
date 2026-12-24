//! Which engine conversation belongs to which Botkins session: `sessions.json` of
//! `providers/sessions.mjs`.
//!
//! The file holds `{ [sessionId]: { ref, folder?, plan?, memberHome? } }`, as the JavaScript host
//! writes it, so a chat goes on when one host takes over from the other. A damaged file only costs
//! the link to older conversations.

use std::{
    path::PathBuf,
    sync::{Mutex, MutexGuard},
};

use bk_base::{Json, Map, Value};

pub struct SessionStore {
    file: Option<PathBuf>,
    records: Mutex<Map>,
}

impl SessionStore {
    /// Reads the records. Without a file they are kept in memory only.
    pub fn open(file: Option<PathBuf>) -> Self {
        let records = file
            .as_ref()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|value| if let Value::Object(map) = value { Some(map) } else { None })
            .unwrap_or_default();
        Self { file, records: Mutex::new(records) }
    }

    fn records(&self) -> MutexGuard<'_, Map> {
        self.records.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn get(&self, session: &str) -> Option<Value> {
        self.records().get(session).cloned()
    }

    /// The engine's own id of the conversation.
    pub fn reference(&self, session: &str) -> Option<String> {
        self.records().get(session).and_then(|record| record.filled("ref")).map(str::to_owned)
    }

    pub fn set(&self, session: &str, record: Value) {
        let mut records = self.records();
        records.insert(session.to_owned(), record);
        self.save(&records);
    }

    /// Changes one record in place, if there is one.
    pub fn update(&self, session: &str, change: impl FnOnce(&mut Value)) {
        let mut records = self.records();
        if let Some(record) = records.get_mut(session) {
            change(record);
            self.save(&records);
        }
    }

    pub fn delete(&self, session: &str) {
        let mut records = self.records();
        if records.shift_remove(session).is_some() {
            self.save(&records);
        }
    }

    fn save(&self, records: &Map) {
        let Some(file) = &self.file else { return };
        let write = || -> std::io::Result<()> {
            if let Some(parent) = file.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let temporary = PathBuf::from(format!("{}.tmp", file.display()));
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            std::io::Write::write_all(&mut options.open(&temporary)?, serde_json::to_string(records)?.as_bytes())?;
            std::fs::rename(&temporary, file)
        };
        if let Err(error) = write() {
            tracing::warn!(%error, "could not save the session records");
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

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
