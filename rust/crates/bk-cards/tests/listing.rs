//! What a page of Files or Media holds, and that looking at its files keeps nobody else waiting.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bk_base::{Json, Value, json};
use bk_cards::artifacts::{Artifacts, Ctx, Record};
use bk_core::{Headless, Opening, Workspace};
use bk_state::{Bot, Chat, State};
use tokio_util::sync::CancellationToken;

struct World {
    dir: tempfile::TempDir,
    ws: Arc<Workspace>,
}

fn world() -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "bot".into(), name: "Bot".into(), ..Bot::default() });
        state.push_chat(Chat { id: "chat".into(), bot_id: "bot".into(), time: 1, ..Chat::default() });
    }
    World { dir, ws }
}

impl World {
    fn file(&self, name: &str) -> PathBuf {
        let path = self.dir.path().join(name);
        std::fs::write(&path, name).unwrap();
        path
    }

    /// Records what the bot showed in message `at`, which is also its time: a later one is newer.
    fn record(&self, artifacts: &Artifacts, state: &State, path: &Path, at: i64) -> Value {
        let record =
            Record { bot_id: "bot".into(), chat_id: Some("chat".into()), message_index: Some(at), source: "tool".into(), time: Some(at), ..Record::default() };
        artifacts.record(&Ctx { ws: &self.ws, state }, &path.to_string_lossy(), &record).expect("recorded")
    }

    fn add(&self, artifacts: &Artifacts, path: &Path, at: i64) -> Value {
        let row = self.record(artifacts, &self.ws.read(), path, at);
        artifacts.flush(&self.ws);
        row
    }
}

fn names(page: &Value) -> Vec<&str> {
    page.list("items").iter().filter_map(|item| item.text("name")).collect()
}

#[test]
fn a_page_is_newest_first_filtered_and_its_cursor_is_its_own() {
    let world = world();
    let artifacts = Artifacts::new(&world.ws).unwrap();
    for at in 0..60 {
        let name = if at % 12 == 0 { format!("{at}.png") } else { format!("{at}.txt") };
        world.add(&artifacts, &world.file(&name), at);
    }
    let list = |query: Value| artifacts.list(&world.ws, &query);

    let first = list(json!({"botId": "bot"})).unwrap();
    assert_eq!(names(&first).len(), 50);
    assert_eq!(names(&first)[..2], ["59.txt", "58.txt"]);
    let second = list(json!({"botId": "bot", "cursor": first.at("nextCursor")})).unwrap();
    assert_eq!(names(&second).len(), 10);
    assert_eq!(names(&second)[9], "0.png");
    assert!(second.at("nextCursor").is_null());

    let media = list(json!({"botId": "bot", "chatId": "chat", "kind": "media"})).unwrap();
    assert_eq!(names(&media), ["48.png", "36.png", "24.png", "12.png", "0.png"]);
    assert!(names(&list(json!({"botId": "bot", "chatId": "another"})).unwrap()).is_empty());
    assert!(list(json!({"botId": "bot", "kind": "media", "cursor": first.at("nextCursor")})).is_err());

    // A file that is gone leaves the index, also after it is opened again.
    std::fs::remove_file(world.dir.path().join("59.txt")).unwrap();
    assert_eq!(names(&list(json!({"botId": "bot"})).unwrap())[0], "58.txt");
    artifacts.flush(&world.ws);
    assert_eq!(Artifacts::new(&world.ws).unwrap().ids_of_chat("chat", &["tool"]).len(), 59);
}

/// Holds up whoever describes a page: the list of its versions is a pipe that nobody has written yet.
#[cfg(unix)]
mod stalled {
    use std::io::Write as _;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use sha2::{Digest as _, Sha256};

    use super::*;

    fn id(row: &Value) -> String {
        row.text("id").expect("an id").to_owned()
    }

    fn pipe_for(ws: &Workspace, page: &str) -> PathBuf {
        let key = |text: &str| Sha256::digest(text.as_bytes()).iter().take(16).map(|byte| format!("{byte:02x}")).collect::<String>();
        let folder = ws.dir().join("page-versions").join(key("chat")).join(key(page));
        std::fs::create_dir_all(&folder).unwrap();
        let pipe = folder.join("index.json");
        assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
        pipe
    }

    /// Runs `list` up to the page, then `others` while it stands there. Gives what was listed, and
    /// whether the others got through without it.
    fn while_listing(pipe: PathBuf, list: impl FnOnce() -> Value + Send, others: impl FnOnce() + Send) -> (Value, bool) {
        thread::scope(|scope| {
            let listing = scope.spawn(list);
            let (opened, reached) = mpsc::channel();
            // Opening a pipe to write returns once its reader is there.
            thread::spawn(move || opened.send(std::fs::OpenOptions::new().write(true).open(pipe)));
            let mut pipe = reached.recv_timeout(Duration::from_secs(30)).expect("the listing got to the page").unwrap();
            let (done, told) = mpsc::channel();
            scope.spawn(move || {
                others();
                let _ = done.send(());
            });
            let free = told.recv_timeout(Duration::from_secs(10)).is_ok();
            pipe.write_all(b"[]").unwrap();
            drop(pipe);
            (listing.join().unwrap(), free)
        })
    }

    #[test]
    fn a_listing_holds_neither_the_state_nor_the_index_while_it_looks_at_files() {
        a_listing_stands_while_others_record("new.txt");
    }

    /// Recording a page asks for its versions, as the stalled listing does for another.
    #[test]
    fn a_listing_stalled_on_a_page_lets_another_page_be_recorded() {
        a_listing_stands_while_others_record("new.html");
    }

    fn a_listing_stands_while_others_record(new: &str) {
        let world = world();
        let [replaced, moved, page, missing] = ["replaced.txt", "moved.txt", "page.html", "missing.txt"].map(|name| world.file(name));
        let before = Artifacts::new(&world.ws).unwrap();
        // The order they are looked at: two that are not there just then, the page, one more.
        let replaced_id = id(&world.add(&before, &replaced, 1));
        let moved_id = id(&world.add(&before, &moved, 2));
        let shown = world.add(&before, &page, 3);
        world.add(&before, &missing, 4);
        // Opened again, so that nothing of the page is in memory yet.
        let artifacts = Artifacts::new(&world.ws).unwrap();
        let pipe = pipe_for(&world.ws, shown.text("path").unwrap());
        let away = world.dir.path().join("away");
        std::fs::remove_file(&replaced).unwrap();
        std::fs::rename(&moved, &away).unwrap();
        std::fs::remove_file(&missing).unwrap();
        let new = world.dir.path().join(new);

        let (listed, free) = while_listing(
            pipe,
            || artifacts.list(&world.ws, &json!({"botId": "bot"})).unwrap(),
            || {
                // As the chat reader does: the index is asked while the state is held to change it.
                let mut state = world.ws.write();
                state.chat_mut("chat").unwrap().title = Some("Renamed".into());
                std::fs::write(&replaced, "another").unwrap();
                world.record(&artifacts, &state, &replaced, 1);
                // The same file back where it was: its row has nothing new to say.
                std::fs::rename(&away, &moved).unwrap();
                world.record(&artifacts, &state, &moved, 2);
                std::fs::write(&new, "new").unwrap();
                world.record(&artifacts, &state, &new, 5);
            },
        );

        assert!(free, "the listing kept a change of the state waiting");
        assert_eq!(names(&listed), ["page.html", "moved.txt", "replaced.txt"]);
        artifacts.flush(&world.ws);
        let kept = Artifacts::new(&world.ws).unwrap();
        let at = |path: &Path| kept.ids_at(&bk_base::os::realpath(path.parent().unwrap()).unwrap().join(path.file_name().unwrap()).to_string_lossy());
        assert_eq!(at(&replaced), [replaced_id]);
        assert_eq!(at(&moved), [moved_id]);
        assert_eq!(at(&new).len(), 1);
        assert!(at(&missing).is_empty());
    }

    #[test]
    fn a_listing_stalled_on_a_page_lets_a_chat_be_deleted() {
        let world = world();
        let page = world.file("page.html");
        let shown = world.add(&Artifacts::new(&world.ws).unwrap(), &page, 1);
        let artifacts = Artifacts::new(&world.ws).unwrap();
        let pipe = pipe_for(&world.ws, shown.text("path").unwrap());

        let (listed, free) = while_listing(
            pipe,
            || artifacts.list(&world.ws, &json!({"botId": "bot"})).unwrap(),
            || {
                // A deleted chat takes its versions along, with the state held.
                let _state = world.ws.write();
                artifacts.pages().versions.forget_chat("another");
            },
        );

        assert!(free, "the listing kept a chat from being deleted");
        assert_eq!(names(&listed), ["page.html"]);
    }

    /// A build can put a report where a folder was that somebody has open.
    #[test]
    fn a_folder_that_became_a_page_is_unavailable_without_reading_its_versions() {
        let world = world();
        std::fs::create_dir_all(world.dir.path().join("shared/report.html")).unwrap();
        let artifacts = Artifacts::new(&world.ws).unwrap();
        let shared = world.add(&artifacts, &world.dir.path().join("shared"), 1);
        let list = |chat: &str, folder: &str| artifacts.list(&world.ws, &json!({"botId": "bot", "chatId": chat, "folder": folder}));
        let child = list("chat", &id(&shared)).unwrap().list("items")[0].clone();
        assert!(names(&list("chat", &id(&child)).unwrap()).is_empty());
        assert!(list("another", &id(&child)).is_err());

        let report = child.text("path").unwrap();
        std::fs::remove_dir(report).unwrap();
        std::fs::write(report, "<p>report</p>").unwrap();
        let pipe = pipe_for(&world.ws, report);

        thread::scope(|scope| {
            let (done, told) = mpsc::channel();
            scope.spawn(move || done.send(list("chat", &id(&child)).is_err()));
            let listed = told.recv_timeout(Duration::from_secs(10));
            if listed.is_err() {
                // Let the one that reads it go on, so that the test can fail.
                std::fs::OpenOptions::new().write(true).open(&pipe).unwrap().write_all(b"[]").unwrap();
            }
            assert_eq!(listed, Ok(true), "the folder that is gone was looked up by reading the page");
        });
    }

    /// A lookup in the copy of the rows finds what the index would: a folder by its path, through the
    /// shared folder above it, and any other folder of the computer.
    #[test]
    fn a_folder_is_found_by_its_path_too() {
        let world = world();
        std::fs::create_dir_all(world.dir.path().join("shared/inner")).unwrap();
        std::fs::create_dir(world.dir.path().join("loose")).unwrap();
        world.file("shared/inner/a.txt");
        world.file("loose/b.txt");
        let artifacts = Artifacts::new(&world.ws).unwrap();
        let shared = world.add(&artifacts, &world.dir.path().join("shared"), 1);
        let root = Path::new(shared.text("path").unwrap()).parent().unwrap().to_owned();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, root.join("alias")).unwrap();
        let only = |folder: &str| {
            let path = root.join(folder);
            artifacts.list(&world.ws, &json!({"botId": "bot", "folder": path.to_string_lossy()})).unwrap().list("items")[0].clone()
        };

        // Through the shared folder above, under its row.
        let through = URL_SAFE_NO_PAD.encode(json!([id(&shared), "inner/a.txt"]).to_string());
        assert_eq!(id(&only("shared/inner")), format!("child:{through}"));
        // Another name for where the shared folder is, as a system has for some, still finds it.
        #[cfg(unix)]
        assert!(id(&only("alias/shared")).starts_with("child:"));
        assert_eq!(id(&only("loose")), root.join("loose/b.txt").to_string_lossy());
    }

    #[test]
    fn a_folder_page_holds_neither_while_it_describes_its_entries() {
        a_folder_stands_while_another_records("other.txt");
    }

    #[test]
    fn a_folder_stalled_on_a_page_lets_another_page_be_recorded() {
        a_folder_stands_while_another_records("other.html");
    }

    fn a_folder_stands_while_another_records(other: &str) {
        let world = world();
        let folder = world.dir.path().join("shared");
        std::fs::create_dir(&folder).unwrap();
        world.file("shared/page.html");
        let other = world.file(other);
        let artifacts = Artifacts::new(&world.ws).unwrap();
        let shared = world.add(&artifacts, &folder, 1);
        let pipe = pipe_for(&world.ws, &format!("{}/page.html", shared.text("path").unwrap()));

        let (listed, free) = while_listing(
            pipe,
            || artifacts.list(&world.ws, &json!({"botId": "bot", "folder": id(&shared)})).unwrap(),
            || {
                let state = world.ws.write();
                world.record(&artifacts, &state, &other, 2);
            },
        );

        assert!(free, "the folder's page kept a change of the state waiting");
        assert_eq!(names(&listed), ["page.html"]);
    }
}
