//! The views that bots get of people and topics are made while the rest of the host goes on, and never from memories that are gone.

mod common;

use std::{
    cell::{Cell, RefCell},
    fs,
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime},
};
#[cfg(unix)]
use std::{path::PathBuf, sync::mpsc, thread::JoinHandle};

use bk_base::{Value, json};
#[cfg(unix)]
use bk_core::Feature;
use bk_core::{Headless, Opening, Registry, Workspace, people::ChatPeople};
use bk_memory::{
    Remembers,
    ground::{FtsDoc, FtsRow, Ground, Index},
    people::{rebuild_all_domains, rebuild_derived},
    recall::{rebuild_memory_fts_index_beside, search_tiered_memory},
};
use bk_state::{Bot, Chat, List, Run};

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

/// Makes the views on a thread that waits at this file. It goes on once the pipe is removed and the writer dropped, in this order:
/// whoever reads the file a second time then finds none, instead of a pipe that nobody writes to.
#[cfg(unix)]
fn rebuild_that_waits(ws: &Arc<Workspace>, memory: &Arc<Remembers>, file: &str) -> (JoinHandle<bk_base::Result<()>>, PathBuf, fs::File) {
    // Reading a pipe waits for whoever writes to it, like a slow disk.
    let pipe = ws.dir().join("memory/@owner").join(file);
    fs::create_dir_all(pipe.parent().expect("a folder")).expect("folders");
    let name = std::ffi::CString::new(pipe.to_str().expect("a plain path")).expect("a plain path");
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    let (ws, memory) = (ws.clone(), memory.clone());
    let rebuild = std::thread::spawn(move || memory.rebuild_people_derived(&ws, None));
    let writer = fs::OpenOptions::new().write(true).open(&pipe).expect("the rebuild reads the pipe");
    (rebuild, pipe, writer)
}

#[cfg(unix)]
#[test]
fn the_workspace_goes_on_while_views_are_made() {
    let (_dir, ws, memory) = host(&["ada", "bo"]);
    put(ws.dir(), "bank/opinion.jsonl", &fact("mem_1", "opinion", "Likes window seats", &["ada"], json!({"domain": "travel"})));
    let (rebuild, pipe, writer) = rebuild_that_waits(&ws, &memory, "bank/world.jsonl");
    let (changed, was_changed) = mpsc::channel();
    {
        let ws = ws.clone();
        std::thread::spawn(move || {
            ws.write().bots_mut()[1].name = "Bo".into();
            let _ = changed.send(());
        });
    }
    let free = was_changed.recv_timeout(Duration::from_secs(5));
    fs::remove_file(&pipe).expect("removed");
    drop(writer);
    rebuild.join().expect("no panic").expect("made");
    assert!(free.is_ok(), "a change waited for the views");
    assert!(view(ws.dir(), "ada", "domains/travel.md").contains("Likes window seats"));
}

#[cfg(unix)]
#[test]
fn a_bot_deleted_while_views_are_made_does_not_come_back() {
    for remembers in [true, false] {
        let (_dir, ws, memory) = host(&["ada", "bo"]);
        ws.write().settings_mut()["continuityShare"] = json!("all");
        put(ws.dir(), "bank/world.jsonl", &fact("mem_1", "world", "Has a blue bicycle", &["ada"], json!({"domain": "home"})));
        let folder = ws.dir().join("memory/bo");
        if remembers {
            memory.rebuild_people_derived(&ws, None).expect("made");
            assert!(view(ws.dir(), "bo", "domains/home.md").contains("blue bicycle"), "what all bots may know");
        }
        let (rebuild, pipe, writer) = rebuild_that_waits(&ws, &memory, "people/index.json");
        {
            let mut state = ws.write();
            memory.bot_goes(&ws, &mut state, "bo");
            state.bots_mut().retain(|bot| bot.id != "bo");
        }
        assert!(!folder.exists());
        fs::remove_file(&pipe).expect("removed");
        drop(writer);
        rebuild.join().expect("no panic").expect("made");
        assert!(view(ws.dir(), "ada", "domains/home.md").contains("blue bicycle"));
        assert!(!folder.exists(), "it had views: {remembers}");
        // Views asked for before it was deleted, and made after.
        memory.rebuild_people_derived(&ws, Some(&["bo".to_owned()])).expect("made");
        assert!(!folder.exists(), "it had views: {remembers}");
    }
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
    fn chats(&self) -> &List<Chat> {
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

/// An index that is slow: when it is made for the first time, the owner erases a fact before it is written down.
struct Slow {
    world: common::World,
    docs: RefCell<Vec<FtsDoc>>,
    made: Cell<usize>,
}

impl Index for Slow {
    fn rebuild(&self, docs: &[FtsDoc]) -> bool {
        self.made.set(self.made.get() + 1);
        if self.made.get() == 1 {
            put(self.world.dir(), "bank/world.jsonl", &fact("mem_2", "world", "Has a blue bicycle", &["bo"], json!({})));
        }
        *self.docs.borrow_mut() = docs.to_vec();
        true
    }
    fn upsert(&self, _doc: &FtsDoc) -> bool {
        false
    }
    fn delete(&self, _entry_id: &str) -> bool {
        false
    }
    fn count(&self) -> usize {
        self.docs.borrow().len()
    }
    fn search(&self, _query: &str, _limit: usize) -> Option<Vec<FtsRow>> {
        None
    }
}

impl Ground for Slow {
    fn dir(&self) -> &Path {
        self.world.dir()
    }
    fn chat(&self, id: &str) -> Option<&Chat> {
        self.world.chat(id)
    }
    fn chats(&self) -> &List<Chat> {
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
        self.world.settings()
    }
    fn chat_people(&self, chat: &Chat) -> Option<ChatPeople> {
        self.world.chat_people(chat)
    }
    fn index(&self) -> Option<&dyn Index> {
        Some(self)
    }
}

#[test]
fn a_fact_that_was_erased_meanwhile_does_not_come_back_into_the_index() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let world = common::World::new(&json!({"bots": [{"id": "ada"}, {"id": "bo"}]}), dir.path().to_owned());
    let both = fact("mem_1", "world", "Planned a surprise party", &["bo"], json!({})) + &fact("mem_2", "world", "Has a blue bicycle", &["bo"], json!({}));
    put(dir.path(), "bank/world.jsonl", &both);
    let ground = Slow { world, docs: RefCell::default(), made: Cell::new(0) };
    let settled = Cell::new(0);
    let look = || settled.set(settled.get() + 1);
    assert!(rebuild_memory_fts_index_beside(&ground, look));
    let ids = || ground.docs.borrow().iter().map(|doc| doc.entry_id.clone()).collect::<Vec<_>>();
    assert_eq!((ids(), ground.made.get(), settled.get()), (vec!["mem_2".to_owned()], 2, 2));
    // Nothing changes: it is made once.
    assert!(rebuild_memory_fts_index_beside(&ground, look));
    assert_eq!((ids(), ground.made.get()), (vec!["mem_2".to_owned()], 3));
}

/// The first search fills an empty index, and nobody waits for that.
#[test]
fn a_fact_that_was_erased_while_a_search_fills_the_index_does_not_come_back() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let world = common::World::new(&json!({"bots": [{"id": "ada"}, {"id": "bo"}]}), dir.path().to_owned());
    let both = fact("mem_1", "world", "Planned a surprise party", &["bo"], json!({})) + &fact("mem_2", "world", "Has a blue bicycle", &["bo"], json!({}));
    put(dir.path(), "bank/world.jsonl", &both);
    let ground = Slow { world, docs: RefCell::default(), made: Cell::new(0) };
    let settled = Cell::new(0);
    let search = || search_tiered_memory(&ground, "bo", &json!({"query": "bicycle"}), || settled.set(settled.get() + 1)).expect("an answer");
    assert_eq!(search()["results"][0]["id"], "mem_2");
    assert_eq!(ground.docs.borrow().iter().map(|doc| doc.entry_id.as_str()).collect::<Vec<_>>(), ["mem_2"]);
    assert_eq!((ground.made.get(), settled.get()), (2, 2));
    search();
    assert_eq!(ground.made.get(), 2, "it is there now");
}

#[test]
fn what_an_earlier_version_left_is_brought_over_once_and_never_beside_a_change() {
    let (_dir, ws, memory) = host(&["ada", "bo"]);
    let folder = |bot: &str| ws.dir().join("memory").join(bot);
    for (bot, text) in [("ada", "- Likes window seats\n"), ("bo", "- Plays chess\n")] {
        fs::create_dir_all(folder(bot)).expect("a folder");
        fs::write(folder(bot).join("MEMORY.md"), text).expect("written");
    }
    let search = |bot: &str| memory.searching(&ws, bot, |memory, settled| memory.search(bot, &json!({"query": "window"}), settled));
    // The first time takes longer: the patterns that a text is checked with are made.
    search("bo").expect("an answer");
    assert!(folder("bo").join(".migrated.json").exists());
    std::thread::scope(|scope| {
        // Somebody who changes a memory has the state.
        let state = ws.read();
        let searches: Vec<_> = (0..4).map(|_| scope.spawn(|| search("ada"))).collect();
        std::thread::sleep(Duration::from_millis(200));
        assert!(!folder("ada").join(".migrated.json").exists(), "files changed under somebody's hands");
        drop(state);
        for search in searches {
            assert_eq!(search.join().expect("no panic").expect("an answer")["results"].as_array().map(Vec::len), Some(1));
        }
    });
    assert_eq!(fs::read_to_string(ws.dir().join("memory/@owner/bank/world.jsonl")).expect("the bank").lines().count(), 2);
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
