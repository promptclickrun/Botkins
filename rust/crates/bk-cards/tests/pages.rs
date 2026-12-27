//! A page a bot sends is kept by version ("page-preview-v1"): what the index says of it, and what the
//! apps can read back.

use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use bk_base::{Json, json, now_ms};
use bk_cards::artifacts::{Artifacts, Ctx, Record};
use bk_core::{Headless, Opening, Workspace};
use bk_state::{Bot, Chat};
use tokio_util::sync::CancellationToken;

#[test]
fn each_new_send_of_a_page_is_a_version_the_apps_can_read() {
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
    let artifacts = Artifacts::new(&ws).expect("the index");
    let page = dir.path().join("page.html");
    let note = dir.path().join("note.txt");
    let send = |file: &std::path::Path, message: i64, time: i64| {
        let row = {
            let state = ws.read();
            let record = Record {
                bot_id: "bot".into(),
                chat_id: Some("chat".into()),
                message_index: Some(message),
                source: "media".into(),
                time: Some(time),
                ..Record::default()
            };
            artifacts.record(&Ctx { ws: &ws, state: &state }, &file.to_string_lossy(), &record).expect("recorded")
        };
        artifacts.flush(&ws);
        row.text("id").expect("an id").to_owned()
    };
    let read = |id: &str, options: bk_base::Value| {
        let state = ws.read();
        artifacts.read(&Ctx { ws: &ws, state: &state }, id, Some(&options), None)
    };
    let text = |answer: &bk_base::Value| String::from_utf8(STANDARD.decode(answer.text("data").unwrap_or("")).unwrap()).unwrap();

    std::fs::write(&page, "<p>one</p>").unwrap();
    let id = send(&page, 1, now_ms());
    std::fs::write(&page, "<p>two</p>").unwrap();
    send(&page, 3, now_ms());

    let listed = read(&id, json!({"versions": true})).unwrap();
    assert_eq!(listed.list("versions").iter().map(|version| version.whole("version")).collect::<Vec<_>>(), [Some(2), Some(1)]);
    assert_eq!(listed.at("artifact").whole("pageVersions"), Some(2));
    assert_eq!(text(&read(&id, json!({"at": 1})).unwrap()), "<p>one</p>");
    assert_eq!(text(&read(&id, json!({})).unwrap()), "<p>two</p>");
    assert!(read(&id, json!({"at": 9})).is_err());

    // Old history read again adds none, and a file that is no page has none.
    std::fs::write(&page, "<p>three</p>").unwrap();
    send(&page, 5, now_ms() - 3 * 24 * 60 * 60 * 1000);
    assert_eq!(read(&id, json!({"versions": true})).unwrap().list("versions").len(), 2);
    std::fs::write(&note, "plain").unwrap();
    let other = send(&note, 7, now_ms());
    assert!(read(&other, json!({"versions": true})).unwrap().list("versions").is_empty());
    assert!(read(&other, json!({})).unwrap().at("artifact").whole("pageVersions").is_none());

    // A deleted chat takes its versions with it.
    artifacts.pages().versions.forget_chat("chat");
    assert!(read(&id, json!({"versions": true})).unwrap().list("versions").is_empty());
}

/// Saves still to come when their chat is deleted.
#[cfg(unix)]
mod deleted {
    use bk_cards::{Cards, install};
    use bk_core::{Feature, Registry};
    use bk_state::Message;

    use super::*;

    /// Two chats whose bot sent the same page, both saves still waiting for `flush`.
    struct Waiting {
        _dir: tempfile::TempDir,
        ws: Arc<Workspace>,
        cards: Arc<Cards>,
        page: String,
    }

    fn two_chats_send_a_page() -> Waiting {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let cards = install(&ws, &mut Registry::default()).expect("the cards");
        std::fs::write(dir.path().join("report.html"), "<p>out</p>").unwrap();
        let page = bk_base::os::realpath(dir.path().join("report.html")).unwrap().to_string_lossy().into_owned();
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "bot".into(), name: "Bot".into(), ..Bot::default() });
            for id in ["removed", "kept"] {
                let mut chat = Chat { id: id.into(), bot_id: "bot".into(), time: now_ms(), ..Chat::default() };
                let said = Message { role: "assistant".into(), text: Some(format!("MEDIA: {page}")), time: Some(now_ms()), ..Message::default() };
                chat.messages.push(said);
                state.push_chat(chat);
                cards.events.messages(&ws, &mut state, id);
            }
        }
        Waiting { _dir: dir, ws, cards, page }
    }

    impl Waiting {
        fn delete(&self, chat: &str) {
            let mut state = self.ws.write();
            self.cards.chats_go(&self.ws, &mut state, &[chat.to_owned()]);
            state.remove_chat(chat).expect("the chat");
        }

        /// The newest version of the deleted chat's page and of the other's, in memory and on disk.
        fn kept(&self) -> [[u32; 2]; 2] {
            let reopened = Artifacts::new(&self.ws).expect("the index");
            [&*self.cards.artifacts, &reopened].map(|artifacts| ["removed", "kept"].map(|chat| artifacts.pages().versions.latest(chat, &self.page)))
        }
    }

    #[test]
    fn a_chat_deleted_before_its_save_runs_keeps_no_version() {
        let waiting = two_chats_send_a_page();
        waiting.delete("removed");
        waiting.cards.artifacts.flush(&waiting.ws);
        assert_eq!(waiting.kept(), [[0, 1], [0, 1]]);
    }

    #[test]
    fn a_chat_deleted_while_its_page_is_read_keeps_no_version() {
        use std::io::Write as _;

        let waiting = two_chats_send_a_page();
        let page = std::path::PathBuf::from(&waiting.page);
        std::fs::remove_file(&page).unwrap();
        assert!(std::process::Command::new("mkfifo").arg(&page).status().unwrap().success());
        std::thread::scope(|scope| {
            let flush = scope.spawn(|| waiting.cards.artifacts.flush(&waiting.ws));
            // Opening a pipe to write returns once its reader is there: the first save, the deleted chat's.
            let mut pipe = std::fs::OpenOptions::new().write(true).open(&page).unwrap();
            waiting.delete("removed");
            // The next save finds a plain file.
            std::fs::remove_file(&page).unwrap();
            std::fs::write(&page, "<p>out</p>").unwrap();
            pipe.write_all(b"<p>out</p>").unwrap();
            drop(pipe);
            flush.join().unwrap();
        });
        assert_eq!(waiting.kept(), [[0, 1], [0, 1]]);
    }
}
