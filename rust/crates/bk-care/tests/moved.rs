//! The copy of the data that is made at the first start on data of a release with the JavaScript
//! host: once for each move, whole or not at all, and never in the way of the host that runs.

use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

use bk_base::{Json, Value, json};
use bk_care::{
    moved::{self, RECORD, begin, came_from, dismiss, opened, shown},
    preview::preview_backup_path,
};
use rusqlite::Connection;

static NEVER: AtomicBool = AtomicBool::new(false);

struct Data(tempfile::TempDir);

impl Data {
    /// A data folder that `version` had last, with `rows` of about a kilobyte each.
    fn of(version: Option<&str>, rows: usize) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        std::fs::create_dir_all(data.join("link")).unwrap();
        let this = Self(dir);
        let db = this.open();
        db.execute_batch(
            "PRAGMA journal_mode = WAL; CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE chats (id INTEGER PRIMARY KEY, text TEXT)",
        )
        .unwrap();
        db.execute_batch(&format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {rows}) INSERT INTO chats SELECT i, hex(randomblob(512)) FROM n"
        ))
        .unwrap();
        if let Some(version) = version {
            this.had_by(version);
        }
        let plain = Connection::open(this.data().join("shop-orders.sqlite")).unwrap();
        plain.execute_batch("CREATE TABLE orders (id INTEGER); INSERT INTO orders VALUES (7)").unwrap();
        std::fs::write(this.data().join("window.json"), "{}").unwrap();
        std::fs::write(this.data().join("link/link.json"), r#"{"enabled":true}"#).unwrap();
        std::fs::write(this.config(), r#"{"name":"Studio"}"#).unwrap();
        this
    }

    fn data(&self) -> PathBuf {
        self.0.path().join("data")
    }

    fn config(&self) -> PathBuf {
        self.0.path().join("config.json")
    }

    fn open(&self) -> Connection {
        let db = Connection::open(self.data().join("workspace.db")).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        db
    }

    fn had_by(&self, version: &str) {
        self.open().execute("INSERT OR REPLACE INTO kv VALUES ('__tool_catalog_version', ?)", [version]).unwrap();
    }

    /// A start of this host in `version`: what is copied, once the host is open.
    fn start(&self, version: &str) -> Option<moved::DataCopy> {
        let copy = begin(&self.data(), &[self.config()], version);
        self.had_by(version);
        opened(&self.data());
        copy
    }

    /// The folders of whole copies, the oldest first.
    fn copies(&self) -> Vec<PathBuf> {
        let Ok(entries) = std::fs::read_dir(self.data().join("before-preview")) else { return Vec::new() };
        let mut found: Vec<PathBuf> = entries.map(|entry| entry.unwrap().path()).filter(|path| path.is_dir()).collect();
        found.sort();
        found
    }

    fn record(&self) -> Value {
        serde_json::from_str(&std::fs::read_to_string(self.data().join(RECORD)).unwrap()).unwrap()
    }
}

fn rows(folder: &Path) -> i64 {
    let db = Connection::open(folder.join("workspace.db")).unwrap();
    assert_eq!(db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0)).unwrap(), "ok");
    db.query_row("SELECT count(*) FROM chats", [], |row| row.get(0)).unwrap()
}

#[test]
fn the_first_start_keeps_the_data_as_it_was_while_the_host_goes_on_writing() {
    let data = Data::of(Some("0.18.2"), 20_000);
    // The host that left it was killed, so part of the data is only in the log.
    let left = data.open();
    left.execute("INSERT INTO chats (text) VALUES ('in the log')", []).unwrap();
    let copy = begin(&data.data(), &[data.config()], "0.18.3").expect("a copy is made");
    assert_eq!(shown(&data.data()), Some(json!({"state": "saving"})));
    assert_eq!(preview_backup_path(&data.data()), None, "it isn't named before it is whole");
    // The host opens the data and writes while the copy is on its way.
    data.had_by("0.18.3");
    opened(&data.data());
    let host = data.open();
    let writer = std::thread::spawn(move || {
        let mut longest = Duration::ZERO;
        for _ in 0..200 {
            let began = Instant::now();
            host.execute("INSERT INTO chats (text) VALUES (hex(randomblob(512)))", []).unwrap();
            longest = longest.max(began.elapsed());
        }
        longest
    });
    copy.save(&NEVER);
    assert!(writer.join().unwrap() < Duration::from_secs(1), "a write never waited for the copy");
    let copies = data.copies();
    assert_eq!(copies.len(), 1);
    assert!(copies[0].file_name().unwrap().to_string_lossy().starts_with("0.18.2-20"));
    assert_eq!(preview_backup_path(&data.data()).as_deref(), copies[0].to_str());
    assert_eq!(rows(&copies[0]), 20_001, "with what was in the log, and nothing of what came after");
    let version: String = Connection::open(copies[0].join("workspace.db"))
        .unwrap()
        .query_row("SELECT value FROM kv WHERE key = '__tool_catalog_version'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, "0.18.2");
    let orders: i64 = Connection::open(copies[0].join("shop-orders.sqlite")).unwrap().query_row("SELECT id FROM orders", [], |row| row.get(0)).unwrap();
    assert_eq!(orders, 7, "a database without a log too");
    for name in ["window.json", "link.json", "config.json"] {
        assert!(copies[0].join(name).is_file(), "{name}");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&copies[0]), mode(&copies[0].join("workspace.db"))), (0o700, 0o600));
    }
    assert_eq!((shown(&data.data()), came_from(&data.data())), (None, Some("0.18.2".into())));
}

#[test]
fn a_copy_is_made_once_for_each_move_and_the_old_ones_go() {
    let data = Data::of(Some("0.18.2"), 10);
    data.start("0.18.3").expect("the move").save(&NEVER);
    for version in ["0.18.3", "0.18.3", "0.18.4"] {
        assert!(data.start(version).is_none(), "neither each start nor a next release makes another");
    }
    assert_eq!(data.copies().len(), 1);
    let first = data.copies()[0].clone();
    // Back to the release before, and here again, more than once.
    for _ in 0..3 {
        std::thread::sleep(Duration::from_millis(5));
        data.had_by("0.18.2");
        data.start("0.18.3").expect("a move again").save(&NEVER);
    }
    assert_eq!(data.copies().len(), 2, "the newest and the one before it");
    assert!(!first.exists());
    assert_eq!(preview_backup_path(&data.data()).as_deref(), data.copies()[1].to_str());
    // What isn't a copy of Botkins' own stays.
    std::fs::create_dir(data.data().join("before-preview/mine")).unwrap();
    std::thread::sleep(Duration::from_millis(5));
    data.had_by("0.18.2");
    data.start("0.18.3").unwrap().save(&NEVER);
    assert!(data.data().join("before-preview/mine").is_dir());
    // A person who takes the copies away can still go back, and gets no copy they didn't ask for.
    std::fs::remove_dir_all(data.data().join("before-preview")).unwrap();
    assert!(data.start("0.18.3").is_none());
    assert_eq!(came_from(&data.data()).as_deref(), Some("0.18.2"));
}

#[test]
fn a_host_that_is_ended_halfway_leaves_nothing_that_counts_and_the_next_start_makes_the_copy() {
    let data = Data::of(Some("0.18.2"), 20_000);
    // Killed: nothing is tidied up.
    std::mem::forget(data.start("0.18.3").unwrap());
    let half = data.copies();
    assert!(half.len() == 1 && half[0].file_name().unwrap().to_string_lossy().starts_with(".saving-"), "{half:?}");
    assert_eq!(preview_backup_path(&data.data()), None);
    assert_eq!(data.record().text("copy"), Some("saving"));
    // Stopped in the middle: it ends soon and takes what it wrote with it.
    let copy = data.start("0.18.3").expect("made again, although this host had the data last");
    assert!(!half[0].exists(), "what the killed one left is gone");
    let stop = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let copying = scope.spawn(|| copy.save(&stop));
        std::thread::sleep(Duration::from_millis(15));
        stop.store(true, Ordering::Relaxed);
        let began = Instant::now();
        copying.join().unwrap();
        assert!(began.elapsed() < Duration::from_secs(2));
    });
    assert_eq!(data.copies(), Vec::<PathBuf>::new());
    let copy = data.start("0.18.4").expect("and again, by the release after it");
    copy.save(&NEVER);
    assert_eq!((data.copies().len(), rows(&data.copies()[0])), (1, 20_000));
    assert_eq!((data.record().text("from"), data.record().text("copy")), (Some("0.18.2"), Some("saved")));
    assert!(data.start("0.18.4").is_none());
}

#[test]
fn a_start_that_ended_before_the_data_was_opened_makes_no_second_copy() {
    let data = Data::of(Some("0.18.2"), 10);
    begin(&data.data(), &[], "0.18.3").unwrap().save(&NEVER);
    for _ in 0..3 {
        assert!(begin(&data.data(), &[], "0.18.3").is_none(), "the data still names the release before");
    }
    assert_eq!(data.copies().len(), 1);
}

#[test]
fn a_copy_that_cannot_be_made_is_said_until_one_exists_or_it_is_dismissed() {
    let data = Data::of(Some("0.18.2"), 10);
    // Something is in the way of the folder.
    let root = data.data().join("before-preview");
    std::fs::write(&root, "").unwrap();
    assert!(data.start("0.18.3").is_none(), "the host starts all the same");
    let said = shown(&data.data()).unwrap();
    assert_eq!(said.text("state"), Some("failed"));
    let message = said.text("message").unwrap();
    assert!(
        message.starts_with("No copy of your data from Botkins 0.18.2 was saved, because ") && message.ends_with(" Botkins tries again each time it starts."),
        "{message}"
    );
    assert!(data.start("0.18.3").is_none());
    assert!(shown(&data.data()).is_some(), "at every start");
    // There is room again: the copy is made after all.
    std::fs::remove_file(&root).unwrap();
    data.start("0.18.3").expect("tried again").save(&NEVER);
    assert_eq!((shown(&data.data()), data.copies().len()), (None, 1));
    // Not wanted: it isn't tried again, until the next move.
    let other = Data::of(Some("0.18.1"), 10);
    std::fs::write(other.data().join("before-preview"), "").unwrap();
    other.start("0.18.3");
    dismiss(&other.data()).unwrap();
    assert_eq!(shown(&other.data()), None);
    std::fs::remove_file(other.data().join("before-preview")).unwrap();
    assert!(other.start("0.18.3").is_none());
    assert_eq!(came_from(&other.data()).as_deref(), Some("0.18.1"), "the way back stays");
    other.had_by("0.18.2");
    assert!(other.start("0.18.3").is_some());
    dismiss(&other.data()).unwrap();
    assert_eq!(shown(&other.data()), Some(json!({"state": "saving"})), "one that is on its way goes on");
}

#[test]
fn only_data_of_the_javascript_host_is_copied() {
    assert!(Data::of(Some("0.18.2-preview.1"), 1).start("0.18.3").is_none(), "a preview had this host already");
    let old = Data::of(None, 1);
    old.start("0.18.3").expect("a release so old that it didn't say its version").save(&NEVER);
    assert!(old.copies()[0].file_name().unwrap().to_string_lossy().starts_with("earlier-20"));
    assert_eq!(came_from(&old.data()).as_deref(), Some(""));
    let new = tempfile::tempdir().unwrap();
    assert!(begin(new.path(), &[], "0.18.3").is_none());
    assert_eq!((came_from(new.path()), std::fs::read_dir(new.path()).unwrap().count()), (None, 0), "a new workspace has nothing to keep");
    // The updater of the release before made a copy for a preview of this host, which names both.
    let preview = Data::of(Some("0.18.2-preview.1"), 1);
    std::fs::create_dir(preview.data().join("before-preview")).unwrap();
    std::fs::write(preview.data().join("before-preview/latest.json"), r#"{"path":"/x","from":"0.18.1","to":"0.18.2-preview.1"}"#).unwrap();
    assert!(preview.start("0.18.3").is_none());
    assert_eq!(came_from(&preview.data()).as_deref(), Some("0.18.1"));
    std::fs::write(preview.data().join("before-preview/latest.json"), r#"{"path":"/x","from":"0.18.3","to":"0.18.4"}"#).unwrap();
    assert_eq!(came_from(&preview.data()), None, "a copy from one release of this host to the next says nothing of it");
}
