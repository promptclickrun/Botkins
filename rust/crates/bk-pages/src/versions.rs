//! The versions of the pages a chat's bots sent: a copy of the file each time it was sent with other
//! content than the last time. Kept per chat, so a person who can open the chat can open its versions
//! and nobody else's.

use std::collections::HashMap;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use bk_base::{Json as _, Value, js, json};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

use crate::{MAX_PAGE, hex};

/// The most versions of one page.
pub const MAX_VERSIONS: usize = 20;

/// One saved version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Kept {
    pub version: u32,
    /// When it was sent, in milliseconds.
    pub time: i64,
    pub size: u64,
    sha: String,
}

pub struct Versions {
    root: PathBuf,
    /// Never locked across the disk: files are recorded with the workspace held, and asking for a
    /// page's versions then must not wait for somebody else's read.
    held: Mutex<Held>,
    /// One at a time writes or removes versions.
    writing: Mutex<()>,
}

#[derive(Default)]
struct Held {
    /// What was read or written of each page's index, oldest first.
    pages: HashMap<PathBuf, Arc<Vec<Kept>>>,
    /// How often each chat's folder was removed. What began before a removal is not kept.
    gone: HashMap<PathBuf, u32>,
}

impl Held {
    fn gone(&self, chat: &Path) -> u32 {
        self.gone.get(chat).copied().unwrap_or(0)
    }
}

fn key(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))[..32].to_owned()
}

impl Versions {
    pub fn new(root: PathBuf) -> Self {
        Self { root, held: Mutex::default(), writing: Mutex::new(()) }
    }

    fn dir(&self, chat: &str, path: &str) -> PathBuf {
        self.root.join(key(chat)).join(key(path))
    }

    /// A page's versions, oldest first: from memory, or else read with nothing locked.
    fn index(&self, dir: &Path) -> Arc<Vec<Kept>> {
        let chat = dir.parent().unwrap_or(dir);
        let gone = {
            let held = self.held.lock();
            if let Some(rows) = held.pages.get(dir) {
                return rows.clone();
            }
            held.gone(chat)
        };
        let rows = Arc::new(read(dir));
        let mut held = self.held.lock();
        if held.gone(chat) != gone {
            return rows;
        }
        // A version kept during the read is newer than what was read.
        held.pages.entry(dir.to_path_buf()).or_insert(rows).clone()
    }

    /// How often the chat's versions have been removed. Whoever puts a save off asks this while the
    /// chat is still there, and gives it to [`Self::keep_asked`].
    pub fn removals(&self, chat: &str) -> u32 {
        self.held.lock().gone(&self.root.join(key(chat)))
    }

    /// Keeps the file as the page's next version, unless it is the last one again, too large, or the
    /// chat is removed while it is at it. True when there is a new one.
    pub fn keep(&self, chat: &str, path: &str, time: i64) -> bool {
        self.keep_asked(chat, path, time, self.removals(chat))
    }

    /// [`Self::keep`] for a save asked for when the chat's [`Self::removals`] were these: nothing is
    /// kept when the chat has gone since.
    pub fn keep_asked(&self, chat: &str, path: &str, time: i64, removals: u32) -> bool {
        let Ok(file) = std::fs::File::open(path) else { return false };
        let mut bytes = Vec::new();
        if file.take(MAX_PAGE + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_PAGE {
            return false;
        }
        let sha = hex(&Sha256::digest(&bytes));
        let dir = self.dir(chat, path);
        // Read before taking the turn to write, which a chat that goes waits for.
        self.index(&dir);
        let _writing = self.writing.lock();
        // No chat goes while this has the turn to write.
        if self.removals(chat) != removals {
            return false;
        }
        let mut rows = Vec::clone(&self.index(&dir));
        if rows.last().is_some_and(|last| last.sha == sha) {
            return false;
        }
        let version = rows.last().map_or(1, |last| last.version + 1);
        if let Err(error) = write(&dir, &dir.join(format!("{version}.html")), &bytes) {
            tracing::warn!("Couldn't keep a page's version: {error}");
            return false;
        }
        rows.push(Kept { version, time, size: bytes.len() as u64, sha });
        let old: Vec<Kept> = rows.drain(..rows.len().saturating_sub(MAX_VERSIONS)).collect();
        let index: Vec<Value> = rows.iter().map(|row| json!({"version": row.version, "time": row.time, "size": row.size, "sha": row.sha})).collect();
        if let Err(error) = write(&dir, &dir.join("index.json"), js::stringify(&Value::Array(index)).as_bytes()) {
            tracing::warn!("Couldn't keep a page's version: {error}");
        }
        self.held.lock().pages.insert(dir.clone(), Arc::new(rows));
        // Only now that nobody is told of them.
        for old in old {
            let _ = std::fs::remove_file(dir.join(format!("{}.html", old.version)));
        }
        true
    }

    /// The page's versions, newest first.
    pub fn list(&self, chat: &str, path: &str) -> Vec<Kept> {
        self.index(&self.dir(chat, path)).iter().rev().cloned().collect()
    }

    /// The newest version's number, 0 when none is kept.
    pub fn latest(&self, chat: &str, path: &str) -> u32 {
        self.index(&self.dir(chat, path)).last().map_or(0, |last| last.version)
    }

    /// The file of one version.
    pub fn file(&self, chat: &str, path: &str, version: u32) -> Option<PathBuf> {
        self.list(chat, path).iter().any(|row| row.version == version).then(|| self.dir(chat, path).join(format!("{version}.html")))
    }

    /// Removes every version of a chat's pages: the chat is gone.
    pub fn forget_chat(&self, chat: &str) {
        let dir = self.root.join(key(chat));
        let _writing = self.writing.lock();
        let _ = std::fs::remove_dir_all(&dir);
        // After the files: a read that began before they went is not kept.
        let mut held = self.held.lock();
        held.pages.retain(|kept, _| !kept.starts_with(&dir));
        *held.gone.entry(dir).or_default() += 1;
    }
}

/// A page's index as it is on disk, empty when there is none.
fn read(dir: &Path) -> Vec<Kept> {
    let text = std::fs::read_to_string(dir.join("index.json")).unwrap_or_default();
    let rows = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    rows.as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            Some(Kept {
                version: u32::try_from(row.whole("version")?).ok()?,
                time: row.whole("time")?,
                size: u64::try_from(row.whole("size")?).ok()?,
                sha: row.text("sha")?.to_owned(),
            })
        })
        .collect()
}

fn write(dir: &Path, file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let partial = file.with_extension("partial");
    std::fs::write(&partial, bytes)?;
    std::fs::rename(partial, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_version_is_kept_only_when_the_page_changed() {
        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("page.html");
        let path = page.to_str().unwrap();
        let versions = Versions::new(dir.path().join("kept"));
        std::fs::write(&page, "<p>one</p>").unwrap();
        assert!(versions.keep("chat", path, 1));
        assert!(!versions.keep("chat", path, 2));
        std::fs::write(&page, "<p>two</p>").unwrap();
        assert!(versions.keep("chat", path, 3));
        let list = versions.list("chat", path);
        assert_eq!(list.iter().map(|row| (row.version, row.time)).collect::<Vec<_>>(), [(2, 3), (1, 1)]);
        assert_eq!(std::fs::read_to_string(versions.file("chat", path, 1).unwrap()).unwrap(), "<p>one</p>");
        assert!(versions.file("chat", path, 3).is_none());
        // Another chat has its own, and a new start reads what was kept.
        assert!(versions.list("other", path).is_empty());
        assert_eq!(Versions::new(dir.path().join("kept")).list("chat", path), list);
        versions.forget_chat("chat");
        assert!(versions.list("chat", path).is_empty());
    }

    /// Makes the page's index a pipe, so that `read` stands on it. Runs `others` meanwhile, with the
    /// pipe out of their way, and then writes `then` to the reader.
    #[cfg(unix)]
    fn while_reading<T: Send>(versions: &Versions, chat: &str, path: &str, read: impl FnOnce() -> T + Send, others: impl FnOnce() + Send, then: &str) -> T {
        use std::io::Write as _;
        use std::sync::mpsc;
        use std::time::Duration;

        let index = versions.dir(chat, path).join("index.json");
        std::fs::create_dir_all(index.parent().unwrap()).unwrap();
        assert!(std::process::Command::new("mkfifo").arg(&index).status().unwrap().success());
        std::thread::scope(|scope| {
            let reading = scope.spawn(read);
            // Opening a pipe to write returns once its reader is there.
            let mut pipe = std::fs::OpenOptions::new().write(true).open(&index).unwrap();
            std::fs::remove_file(&index).unwrap();
            let (done, told) = mpsc::channel();
            scope.spawn(move || {
                others();
                let _ = done.send(());
            });
            let free = told.recv_timeout(Duration::from_secs(10));
            pipe.write_all(then.as_bytes()).unwrap();
            drop(pipe);
            assert!(free.is_ok(), "the read held up the others");
            reading.join().unwrap()
        })
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_read_holds_up_nobody_and_keeps_nothing_that_changed_meanwhile() {
        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("page.html");
        let path = page.to_str().unwrap();
        std::fs::write(&page, "<p>now</p>").unwrap();
        let versions = Versions::new(dir.path().join("kept"));
        for (chat, goes) in [("stays", false), ("goes", true)] {
            let read = while_reading(
                &versions,
                chat,
                path,
                || versions.latest(chat, path),
                || {
                    assert_eq!(versions.latest("another", path), 0);
                    assert!(versions.keep(chat, path, 1));
                    if goes {
                        versions.forget_chat(chat);
                    }
                },
                r#"[{"version":7,"time":0,"size":1,"sha":"old"}]"#,
            );
            // Kept meanwhile: the reader gets that. Gone meanwhile: it has what it read, this once.
            assert_eq!(read, if goes { 7 } else { 1 });
            assert_eq!(versions.latest(chat, path), u32::from(!goes));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_version_being_kept_when_its_chat_goes_does_not_come_back() {
        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("page.html");
        let path = page.to_str().unwrap();
        std::fs::write(&page, "<p>now</p>").unwrap();
        for (gone, kept) in [("chat", false), ("another", true)] {
            let root = dir.path().join(gone);
            let versions = Versions::new(root.clone());
            let saved = while_reading(&versions, "chat", path, || versions.keep("chat", path, 1), || versions.forget_chat(gone), "[]");
            assert_eq!(saved, kept);
            assert_eq!(versions.latest("chat", path), u32::from(kept));
            assert_eq!(Versions::new(root).latest("chat", path), u32::from(kept));
        }
    }

    #[test]
    fn a_save_put_off_until_after_its_chat_went_keeps_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("page.html");
        let path = page.to_str().unwrap();
        std::fs::write(&page, "<p>now</p>").unwrap();
        let versions = Versions::new(dir.path().join("kept"));
        let asked = versions.removals("chat");
        versions.forget_chat("another");
        assert!(versions.keep_asked("chat", path, 1, asked));
        versions.forget_chat("chat");
        assert!(!versions.keep_asked("chat", path, 2, asked));
        assert_eq!(versions.latest("chat", path), 0);
        // What is asked for afterwards is a new save.
        assert!(versions.keep("chat", path, 3));
    }

    /// The write of the index stands on a pipe. Its second name, outside the chat's folder, lets the
    /// test release the writer even if the folder has been taken from under it.
    #[cfg(unix)]
    #[test]
    fn a_chat_that_goes_while_its_version_is_written_keeps_nothing() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("page.html");
        let path = page.to_str().unwrap();
        std::fs::write(&page, "<p>now</p>").unwrap();
        let root = dir.path().join("kept");
        let versions = Versions::new(root.clone());
        let folder = versions.dir("chat", path);
        std::fs::create_dir_all(&folder).unwrap();
        let (partial, other) = (folder.join("index.partial"), dir.path().join("release"));
        assert!(std::process::Command::new("mkfifo").arg(&partial).status().unwrap().success());
        std::fs::hard_link(&partial, &other).unwrap();
        std::thread::scope(|scope| {
            let keeping = scope.spawn(|| versions.keep("chat", path, 1));
            // The page's copy is written just before the index is.
            while !folder.join("1.html").exists() {
                std::thread::sleep(Duration::from_millis(5));
            }
            let (done, gone) = mpsc::channel();
            let versions = &versions;
            scope.spawn(move || {
                versions.forget_chat("chat");
                let _ = done.send(());
            });
            let early = gone.recv_timeout(Duration::from_millis(200));
            std::io::copy(&mut std::fs::File::open(&other).unwrap(), &mut std::io::sink()).unwrap();
            keeping.join().unwrap();
            assert!(early.is_err(), "the chat went in the middle of a write");
        });
        assert_eq!(versions.latest("chat", path), 0);
        assert_eq!(Versions::new(root).latest("chat", path), 0);
    }

    #[test]
    fn only_the_last_twenty_stay() {
        let dir = tempfile::tempdir().unwrap();
        let page = dir.path().join("page.html");
        let path = page.to_str().unwrap();
        let versions = Versions::new(dir.path().join("kept"));
        for n in 0..25 {
            std::fs::write(&page, format!("<p>{n}</p>")).unwrap();
            assert!(versions.keep("chat", path, n));
        }
        let list = versions.list("chat", path);
        assert_eq!((list.len(), list[0].version, list[19].version), (MAX_VERSIONS, 25, 6));
        assert!(versions.file("chat", path, 5).is_none());
    }
}
