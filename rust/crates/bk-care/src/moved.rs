//! The copy of the data that is made when this host opens, for the first time, data that a release
//! with the JavaScript host left ([`crate::preview::LAST_JAVASCRIPT`] and before).
//!
//! The updaters of those releases know nothing of the move, and on Windows and with Docker a person
//! makes it by hand, so the copy is made here and not before the install. It never holds the start
//! back: [`begin`] keeps each database as it is now in a read that stays open, copies the small
//! files, and returns; [`DataCopy::save`] writes the databases out beside a host that already runs,
//! with a rest after every few megabytes.
//!
//! The copy is written under a name that counts as no copy, renamed when it is whole, and only then
//! named as the last one. A host that is ended halfway starts over at its next start, as does one
//! that found no room, until a copy exists or the person has said that they don't need one. A copy is
//! made once for each move, never from one release of this host to the next, and the older ones go
//! (see `prune_copies`). Nothing restores it: it is for the person.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags, OptionalExtension, backup};

use crate::{
    disk,
    files::write_atomic,
    preview::{BACKUP_FOLDER, copy, copy_name, is_database, is_javascript, last_copy, name_copy, private_folder, prune_copies, sources},
};

/// What says where the data came from and how its copy goes, in the data folder. It stays when a
/// person takes the copies away, so the way back to where they came from is still offered.
pub const RECORD: &str = "moved-from.json";
/// The release that this one was left for, in the data folder, with installing by itself switched off so that it stays.
const LEFT_FOR: &str = "went-back.json";
/// How long after that an installer may still put this version back: it gives the other one a minute to stay up.
const PUT_BACK_MS: i64 = 15 * 60_000;
/// The database whose host says of itself which version it is.
const DATABASE: &str = "workspace.db";
/// How the name of a copy that isn't whole begins.
const UNFINISHED: &str = ".saving-";
/// How many pages are copied between two rests (4 MB of the usual size).
const PAGES: i32 = 1024;
/// The shortest and the longest rest. In between it lasts as long as the pages took, so a slow disk
/// is left to the host at least half of the time.
const REST: (Duration, Duration) = (Duration::from_millis(5), Duration::from_millis(400));
/// What must still be free when the copy is there, so that it never is what fills the disk.
const SPARE: u64 = 512 * 1024 * 1024;

/// The record of a folder whose file couldn't be written, as on a full disk: this process knows it all the same.
static KNOWN: LazyLock<Mutex<HashMap<PathBuf, Map>>> = LazyLock::new(Mutex::default);

fn read(data: &Path) -> Option<Map> {
    serde_json::from_str::<Value>(&std::fs::read_to_string(data.join(RECORD)).ok()?).ok()?.as_object().cloned()
}

fn record(data: &Path) -> Option<Map> {
    KNOWN.lock().get(data).cloned().or_else(|| read(data))
}

/// Changes the record, here and in its file.
fn change(data: &Path, change: impl FnOnce(&mut Map)) -> Result<()> {
    let mut known = KNOWN.lock();
    let mut record = known.get(data).cloned().or_else(|| read(data)).unwrap_or_default();
    change(&mut record);
    let written = write_atomic(&data.join(RECORD), Value::Object(record.clone()).to_string().as_bytes());
    match written {
        Ok(()) => known.remove(data),
        Err(_) => known.insert(data.to_owned(), record),
    };
    written
}

/// The version that the data came from, when a release with the JavaScript host had it before this
/// one. Empty when that release didn't write its version down.
pub fn came_from(data: &Path) -> Option<String> {
    // A preview of this host that the updater of such a release installed wrote no record, but the
    // copy made for it names both.
    record(data).and_then(|record| record.text("from").map(str::to_owned)).or_else(|| {
        let copied = last_copy(data)?;
        let from = copied.text("from").filter(|from| is_javascript(from))?;
        copied.text("to").is_some_and(|to| !is_javascript(to)).then(|| from.to_owned())
    })
}

/// What a person is shown of the copy while there is something to say: `{ state: "saving" }`, or
/// `{ state: "failed", message }`.
pub fn shown(data: &Path) -> Option<Value> {
    let record = record(data)?;
    match record.text("copy")? {
        "saving" => Some(json!({"state": "saving"})),
        "failed" => Some(json!({"state": "failed", "message": record.text("message").unwrap_or("The copy of your data wasn't saved.")})),
        _ => None,
    }
}

/// The person doesn't need the copy that couldn't be made: it isn't mentioned nor tried again. One
/// that is on its way goes on.
pub fn dismiss(data: &Path) -> Result<()> {
    if record(data).is_some_and(|record| record.text("copy") == Some("failed")) {
        change(data, |record| record.put("copy", "dismissed"))?;
    }
    Ok(())
}

/// The host has opened the data and written its own version into it. Data that names a JavaScript
/// release after this was used by one again.
pub fn opened(data: &Path) {
    if record(data).is_some_and(|record| !record.yes("opened"))
        && let Err(error) = change(data, |record| record.put("opened", true))
    {
        tracing::warn!("what is known of where the data came from was not saved: {}", error.message());
    }
}

/// This version is left for `to`, and installing by itself is switched off for that. The host is ended on the way, so what
/// becomes of it is known at the next start ([`came_back`]).
pub(crate) fn leaving(data: &Path, to: &str) -> Result<()> {
    write_atomic(&data.join(LEFT_FOR), json!({"to": to, "at": bk_base::now_ms()}).to_string().as_bytes())
}

/// Whether going back did not go: `version` runs again, and the release that it was left for never had the data, or was put
/// back at once. One that stayed, and was updated later, was gone back to. Asked before this host writes its own version
/// into the data.
pub(crate) fn came_back(data: &Path, version: &str) -> bool {
    let left = std::fs::read_to_string(data.join(LEFT_FOR)).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let Some(left) = left.filter(|left| left.text("to") != Some(version)) else { return false };
    let at_once = left.at("at").as_i64().is_some_and(|at| bk_base::now_ms() - at < PUT_BACK_MS);
    let last = || open(&data.join(DATABASE)).and_then(|db| last_host(&db)).ok().flatten();
    at_once || last().is_some_and(|last| !is_javascript(&last))
}

/// What became of it is known, or the person has chosen anew.
pub(crate) fn settled(data: &Path) {
    let _ = std::fs::remove_file(data.join(LEFT_FOR));
}

fn open(database: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    db.busy_timeout(Duration::from_secs(10))?;
    Ok(db)
}

/// The version of the host that had the data last: each writes it with its list of tools when it starts.
fn last_host(db: &Connection) -> rusqlite::Result<Option<String>> {
    let there = db.query_row("SELECT 1 FROM sqlite_master WHERE name = 'kv'", [], |_| Ok(())).optional()?.is_some();
    if !there {
        return Ok(None);
    }
    db.query_row("SELECT value FROM kv WHERE key = '__tool_catalog_version'", [], |row| row.get(0)).optional()
}

fn said(error: rusqlite::Error) -> Error {
    Error::new(error.to_string())
}

/// A copy that has begun.
pub struct DataCopy {
    data: PathBuf,
    from: String,
    to: String,
    /// Where it is written, until it is whole.
    unfinished: PathBuf,
    /// The databases, each as it was when this began, for as long as its connection is held.
    databases: Vec<(PathBuf, Connection)>,
}

/// Begins the copy when the data in `data` was last opened by a release with the JavaScript host, or
/// when one that began before isn't there yet. Called before anything opens the data. `files` are
/// kept with it from beside the folder, and `version` is this host's. It never fails: a copy that
/// can't be made is said in Updates (see [`shown`]), and the host starts.
pub fn begin(data: &Path, files: &[PathBuf], version: &str) -> Option<DataCopy> {
    KNOWN.lock().remove(data);
    let database = data.join(DATABASE);
    if !database.is_file() {
        return None;
    }
    clear_unfinished(data);
    let last = match open(&database).and_then(|db| last_host(&db)) {
        Ok(last) => last,
        Err(error) => {
            tracing::warn!("the version that had the data last can't be read: {error}");
            return None;
        }
    };
    let before = read(data).unwrap_or_default();
    let done = !matches!(before.text("copy"), Some("saving" | "failed"));
    let from = match &last {
        // Another release of this host had it: there is only something to do when the copy of the move is missing.
        Some(last) if !is_javascript(last) => before.text("from").filter(|_| !done)?.to_owned(),
        last => {
            let from = last.clone().unwrap_or_default();
            // The start that made the copy ended before the data was opened: it is still the same move.
            if done && before.text("from") == Some(from.as_str()) && !before.yes("opened") {
                return None;
            }
            from
        }
    };
    let begun = change(data, |record| {
        *record = Map::new();
        record.put("from", from.as_str());
        record.put("to", version);
        record.put("at", bk_base::time::iso(bk_base::now_ms()));
        record.put("copy", "saving");
    });
    if let Err(error) = begun {
        tracing::warn!("where the data came from was not saved: {}", error.message());
    }
    let mut copying = DataCopy {
        data: data.to_owned(),
        from,
        to: version.to_owned(),
        unfinished: data.join(BACKUP_FOLDER).join(format!("{UNFINISHED}{}", bk_base::uuid())),
        databases: Vec::new(),
    };
    match copying.prepare(files) {
        Ok(()) => Some(copying),
        Err(error) => {
            copying.failed(&error);
            None
        }
    }
}

/// Takes away what a host that was ended halfway left.
fn clear_unfinished(data: &Path) {
    let Ok(entries) = std::fs::read_dir(data.join(BACKUP_FOLDER)) else { return };
    for entry in entries.filter_map(|entry| entry.ok()) {
        if entry.file_name().to_string_lossy().starts_with(UNFINISHED)
            && let Err(error) = std::fs::remove_dir_all(entry.path())
        {
            tracing::warn!("an unfinished copy of the data was not removed: {error}");
        }
    }
}

fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}

impl DataCopy {
    /// The small files, and a hold on each database as it is now.
    fn prepare(&mut self, files: &[PathBuf]) -> Result<()> {
        let sources = sources(&self.data, files)?;
        let size = |path: &Path| std::fs::metadata(path).map_or(0, |held| held.len());
        // What is still in a database's log belongs to it too.
        let log = |path: &Path| size(&PathBuf::from(format!("{}-wal", path.display())));
        let needs: u64 = sources.iter().map(|source| size(source) + if is_database(source) { log(source) } else { 0 }).sum();
        if let Some(space) = disk::space_at(&self.data)
            && space.free < needs + SPARE
        {
            return Err(Error::new(format!("there is not enough room (it needs {} free, and there is {})", gb(needs + SPARE), gb(space.free))));
        }
        private_folder(&self.data.join(BACKUP_FOLDER))?;
        private_folder(&self.unfinished)?;
        for source in sources {
            let Some(name) = source.file_name() else { continue };
            let to = self.unfinished.join(name);
            if !is_database(&source) {
                copy(&source, &to)?;
                continue;
            }
            let db = open(&source).map_err(said)?;
            let mode: String = db.query_row("PRAGMA journal_mode", [], |row| row.get(0)).map_err(said)?;
            // The first read of a transaction is what holds the database as it is. Without a write-ahead
            // log that would keep the host from writing, so such a database (they are small) is copied now.
            db.execute_batch("BEGIN; SELECT count(*) FROM sqlite_master;").map_err(said)?;
            if mode == "wal" {
                self.databases.push((to, db));
            } else {
                write_out(&db, &to, &AtomicBool::new(false), false)?;
            }
        }
        Ok(())
    }

    /// Writes the databases out, names the copy, and says how it went. It takes as long as it takes:
    /// for a thread of its own. `stop` ends it, with nothing left behind.
    pub fn save(mut self, stop: &AtomicBool) {
        let started = Instant::now();
        match self.write(stop) {
            Ok(Some(path)) => tracing::info!("a copy of the data from {} is in {} (it took {} s)", self.name(), path.display(), started.elapsed().as_secs()),
            Ok(None) => {}
            Err(error) => self.failed(&error),
        }
    }

    fn write(&mut self, stop: &AtomicBool) -> Result<Option<PathBuf>> {
        // Each hold ends with its own database, so the log of one isn't kept for the next.
        for (to, db) in std::mem::take(&mut self.databases) {
            if !write_out(&db, &to, stop, true)? {
                return Ok(None);
            }
        }
        let (at, root) = (bk_base::time::iso(bk_base::now_ms()), self.data.join(BACKUP_FOLDER));
        let path = root.join(copy_name(self.name(), &at));
        std::fs::rename(&self.unfinished, &path)?;
        prune_copies(&root);
        name_copy(&path, self.name(), &self.to, &at)?;
        change(&self.data, |record| {
            record.put("copy", "saved");
            record.shift_remove("message");
        })?;
        Ok(Some(path))
    }

    /// The version it is from, or a word for a release so old that it didn't write one down.
    fn name(&self) -> &str {
        if self.from.is_empty() { "earlier" } else { &self.from }
    }

    fn failed(&self, error: &Error) {
        tracing::warn!("no copy of the data was saved: {}", error.message());
        let from = if self.from.is_empty() { "before this version".to_owned() } else { format!("from Botkins {}", self.from) };
        let why = error.message().trim_end_matches('.');
        let words = format!("No copy of your data {from} was saved, because {why}. Botkins tries again each time it starts.");
        let noted = change(&self.data, |record| {
            record.put("copy", "failed");
            record.put("message", words.as_str());
        });
        if let Err(error) = noted {
            tracing::warn!("that no copy was saved could not be noted: {}", error.message());
        }
    }
}

impl Drop for DataCopy {
    fn drop(&mut self) {
        self.databases.clear();
        let _ = std::fs::remove_dir_all(&self.unfinished);
    }
}

/// Writes a database out as its connection holds it. False when `stop` ended it.
fn write_out(from: &Connection, to: &Path, stop: &AtomicBool, rests: bool) -> Result<bool> {
    let mut db = Connection::open(to).map_err(said)?;
    // Half a copy is thrown away, so it needs no journal; it is flushed once, at its end.
    db.execute_batch("PRAGMA synchronous = OFF;").map_err(said)?;
    db.query_row("PRAGMA journal_mode = OFF", [], |_| Ok(())).map_err(said)?;
    let copying = backup::Backup::new(from, &mut db).map_err(said)?;
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let began = Instant::now();
        match copying.step(PAGES).map_err(said)? {
            backup::StepResult::Done => break,
            backup::StepResult::Busy | backup::StepResult::Locked => std::thread::sleep(Duration::from_millis(100)),
            _ => {}
        }
        if rests {
            std::thread::sleep(began.elapsed().clamp(REST.0, REST.1));
        }
    }
    drop(copying);
    db.close().map_err(|(_, error)| said(error))?;
    std::fs::OpenOptions::new().write(true).open(to)?.sync_all()?;
    bk_base::os::chmod(to, 0o600)?;
    Ok(true)
}
