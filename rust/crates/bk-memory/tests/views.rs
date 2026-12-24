//! The views that bots get of people and topics are made while the rest of the host goes on, and never from memories that are gone.

mod common;

use std::{
    cell::Cell,
    fs,
    path::Path,
    sync::{Arc, mpsc},
    time::{Duration, SystemTime},
};

use bk_base::{Value, json};
use bk_core::{Headless, Opening, Registry, Workspace, people::ChatPeople};
use bk_memory::{
    Remembers,
    ground::Ground,
    people::{rebuild_all_domains, rebuild_derived},
};
use bk_state::{Bot, Chat, Run};

const NOW: i64 = 1_700_000_000_000;

fn fact(id: &str, kind: &str, text: &str, bots: &[&str], extra: Value) -> String {
    let mut entry = json!({
        "v": 1, "id": id, "kind": kind, "text": text, "confidence": 0.95, "sensitivity": "normal", "by": "owner", "bots": bots,
        "source": {"type": "import", "importId": "owner-edit", "provider": "summary", "reviewed": true},
        "createdAt": NOW, "observedAt": NOW, "updatedAt": NOW,
    });
    for (key, value) in extra.as_object().into_iter().flatten() {
        entry[key] = value.clone();
    }
    format!("{entry}\n")
}

fn put(dir: &Path, file: &str, text: &str) {
    let file = dir.join("memory/@owner").join(file);
    fs::create_dir_all(file.parent().expect("a folder")).expect("folders");
    // As the host writes: a new file takes the old one's place.
    let new = file.with_extension("new");
    fs::write(&new, text).expect("written");
    fs::rename(new, file).expect("moved");
}

fn view(dir: &Path, bot: &str, file: &str) -> String {
    fs::read_to_string(dir.join("memory").join(bot).join("derived").join(file)).unwrap_or_default()
}

fn host(bots: &[&str]) -> (tempfile::TempDir, Arc<Workspace>, Arc<Remembers>) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: Default::default(),
    })
    .expect("a workspace");
    ws.write().bots_mut().extend(bots.iter().map(|id| Bot { id: (*id).into(), name: (*id).into(), ..Bot::default() }));
    let memory = bk_memory::install(&ws, &mut Registry::default());
    (dir, ws, memory)
}

#[cfg(unix)]
#[test]
fn the_workspace_goes_on_while_views_are_made() {
    let (_dir, ws, memory) = host(&["ada", "bo"]);
    put(ws.dir(), "bank/opinion.jsonl", &fact("mem_1", "opinion", "Likes window seats", &["ada"], json!({"domain": "travel"})));
    // Reading a pipe waits for whoever writes to it, like a slow disk.
    let pipe = ws.dir().join("memory/@owner/bank/world.jsonl");
    let name = std::ffi::CString::new(pipe.to_str().expect("a plain path")).expect("a plain path");
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    let rebuild = {
        let ws = ws.clone();
        std::thread::spawn(move || memory.rebuild_people_derived(&ws, None))
    };
    let writer = fs::OpenOptions::new().write(true).open(&pipe).expect("the rebuild reads the pipe");
    let (changed, was_changed) = mpsc::channel();
    {
        let ws = ws.clone();
        std::thread::spawn(move || {
            ws.write().bots_mut()[1].name = "Bo".into();
            let _ = changed.send(());
        });
    }
    let free = was_changed.recv_timeout(Duration::from_secs(5));
    // Whoever reads it a second time finds no file, instead of a pipe that nobody writes to.
    fs::remove_file(&pipe).expect("removed");
    drop(writer);
    rebuild.join().expect("no panic").expect("made");
    assert!(free.is_ok(), "a change waited for the views");
    assert!(view(ws.dir(), "ada", "domains/travel.md").contains("Likes window seats"));
}

/// A workspace whose memories change while the views are made: the first look at the settings erases a fact.
struct Moving {
    world: common::World,
    moved: Cell<bool>,
}

impl Ground for Moving {
    fn dir(&self) -> &Path {
        self.world.dir()
    }
    fn chat(&self, id: &str) -> Option<&Chat> {
        self.world.chat(id)
    }
    fn chats(&self) -> &[Chat] {
        self.world.chats()
    }
    fn run(&self, id: &str) -> Option<&Run> {
        self.world.run(id)
    }
    fn bot(&self, id: &str) -> Option<&Bot> {
        self.world.bot(id)
    }
    fn bots(&self) -> &[Bot] {
        self.world.bots()
    }
    fn settings(&self) -> &Value {
        if !self.moved.replace(true) {
            put(self.dir(), "bank/world.jsonl", &fact("mem_2", "world", "Has a blue bicycle", &["bo"], json!({"domain": "home"})));
            rebuild_all_domains(&self.world, None).expect("whoever changes memories makes the views again");
        }
        self.world.settings()
    }
    fn chat_people(&self, chat: &Chat) -> Option<ChatPeople> {
        self.world.chat_people(chat)
    }
}

#[test]
fn a_fact_that_went_meanwhile_does_not_come_back() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let world = common::World::new(&json!({"bots": [{"id": "ada"}, {"id": "bo"}], "settings": {"continuityShare": "all"}}), dir.path().to_owned());
    let both = fact("mem_1", "world", "Planned a surprise party", &["bo"], json!({"domain": "home"}))
        + &fact("mem_2", "world", "Has a blue bicycle", &["bo"], json!({"domain": "home"}));
    put(dir.path(), "bank/world.jsonl", &both);
    let ground = Moving { world, moved: Cell::new(false) };
    rebuild_derived(&ground, None, NOW).expect("made");
    assert!(ground.moved.get());
    for bot in ["ada", "bo"] {
        for file in ["domains/home.md", "domains.md"] {
            let text = view(dir.path(), bot, file);
            assert!(text.contains("blue bicycle") && !text.contains("surprise party"), "{bot} {file}: {text}");
        }
    }
}

#[test]
fn only_views_that_changed_are_written() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let world = common::World::new(&json!({"bots": [{"id": "ada"}, {"id": "bo"}]}), dir.path().to_owned());
    let ada = fact("mem_1", "opinion", "Likes window seats", &["ada"], json!({"domain": "travel"}));
    let bo = fact("mem_2", "opinion", "Likes strong coffee", &["bo"], json!({"domain": "food"}));
    put(dir.path(), "bank/opinion.jsonl", &(ada.clone() + &bo));
    rebuild_derived(&world, None, NOW).expect("made");
    let files = ["ada/derived/domains.md", "ada/derived/domains/travel.md", "bo/derived/domains.md", "bo/derived/domains/food.md"];
    let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
    let written = || files.map(|file| fs::metadata(dir.path().join("memory").join(file)).and_then(|meta| meta.modified()).expect("a view") != old);
    for file in files {
        fs::File::options().write(true).open(dir.path().join("memory").join(file)).and_then(|file| file.set_modified(old)).expect("an old date");
    }
    rebuild_derived(&world, None, NOW + 1_000).expect("made");
    assert_eq!(written(), [false; 4]);
    put(dir.path(), "bank/opinion.jsonl", &(ada + &fact("mem_2", "opinion", "Likes mild coffee", &["bo"], json!({"domain": "food"}))));
    rebuild_derived(&world, None, NOW + 2_000).expect("made");
    assert_eq!(written(), [false, false, true, true]);
    assert!(view(dir.path(), "bo", "domains/food.md").contains("mild coffee"));
}

#[test]
fn views_asked_for_at_once_hold_what_each_wanted() {
    let (_dir, ws, memory) = host(&["ada"]);
    std::thread::scope(|scope| {
        for at in 0..8 {
            let (ws, memory) = (&ws, &memory);
            scope.spawn(move || {
                let subject = json!({"subject": {"type": "person", "slug": format!("friend-{at}")}});
                put(ws.dir(), &format!("people/friend-{at}.jsonl"), &fact(&format!("mem_{at}"), "person", "Plays chess", &["ada"], subject));
                memory.rebuild_people_derived(ws, Some(&["ada".to_owned()])).expect("made");
                let index = view(ws.dir(), "ada", "people-index.md");
                assert!(index.contains(&format!("friend-{at}")), "{at}: {index}");
            });
        }
    });
}
