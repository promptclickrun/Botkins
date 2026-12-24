//! What the host needs of the keeper that the golden scenarios cannot show: the state is never held over work on the disk, a turn walks no
//! folder, and what an edit did is there for the next turn.

#![cfg(unix)]

use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

use bk_base::{Json, Value, json};
use bk_core::{Feature, Headless, Opening, Registry, Workspace};
use bk_plugins::feature::services::Integrations;
use bk_skills::{Neighbours, Options, SkillKeeper};
use bk_state::Bot;
use parking_lot::{Condvar, Mutex};
use tokio_util::sync::CancellationToken;

/// A host whose answer to "can a bot's shell run the command?" takes as long as the test says, for the thread named `stalled` only.
#[derive(Default)]
struct Stall {
    entered: AtomicBool,
    open: Mutex<bool>,
    changed: Condvar,
}

impl Stall {
    fn wait_until_entered(&self) {
        for _ in 0..500 {
            if self.entered.load(Ordering::SeqCst) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("the stalled call never began");
    }

    fn release(&self) {
        *self.open.lock() = true;
        self.changed.notify_all();
    }
}

impl Neighbours for Stall {
    fn reachable(&self) -> bool {
        if thread::current().name() == Some("stalled") {
            self.entered.store(true, Ordering::SeqCst);
            let mut open = self.open.lock();
            while !*open {
                self.changed.wait(&mut open);
            }
        }
        true
    }
}

struct Opened {
    ws: Arc<Workspace>,
    keeper: Arc<SkillKeeper>,
    dir: tempfile::TempDir,
}

fn open(neighbours: Arc<dyn Neighbours>) -> Opened {
    let dir = tempfile::tempdir().expect("a folder");
    let data = dir.path().canonicalize().expect("its path").join("data");
    fs::create_dir_all(&data).expect("data");
    let ws =
        Workspace::open(Opening { dir: data, version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() })
            .expect("a workspace");
    ws.write().bots_mut().push(Bot { id: "pip".into(), name: "pip".into(), ..Bot::default() });
    let mut registry = Registry::default();
    let bundled = vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/desktop/skills")];
    let keeper = bk_skills::install(&ws, &mut registry, Options { bundled, neighbours, mcp: None });
    ws.set_registry(registry);
    keeper.migrate(&mut ws.write());
    Opened { ws, keeper, dir }
}

fn skill(folder: &Path, name: &str, text: &str) {
    fs::create_dir_all(folder.join(name)).expect("a folder");
    fs::write(folder.join(name).join("SKILL.md"), format!("---\nname: {name}\ndescription: {text}\n---\n\n{text}\n")).expect("a skill");
}

/// A folder of skills outside Botkins, linked.
fn linked(opened: &Opened, names: &[&str]) -> PathBuf {
    let folder = opened.dir.path().canonicalize().expect("its path").join("ext");
    for name in names {
        skill(&folder, name, "from a folder");
    }
    opened.keeper.add_from_folder(&folder.to_string_lossy(), &Value::Null).expect("a link");
    folder
}

fn turn(opened: &Opened) -> (Value, Vec<Value>) {
    let state = opened.ws.read();
    (Integrations::skills_for(&*opened.keeper, &state, &bot_of(&state), false), opened.keeper.effective_skills(&state, "pip"))
}

fn bot_of(state: &bk_state::State) -> Bot {
    state.bot("pip").cloned().expect("a bot")
}

#[test]
fn a_warm_turn_walks_no_folder() {
    let opened = open(Arc::new(bk_skills::Alone));
    linked(&opened, &["one", "two"]);
    opened.keeper.rescan();
    opened.keeper.wait_idle();
    let before = opened.keeper.walks();
    assert!(before > 0, "the keeper looked at the folders");
    for _ in 0..3 {
        let (answer, effective) = turn(&opened);
        assert!(answer.list("directories").len() >= 2, "{answer}");
        assert!(effective.iter().any(|skill| skill.text("name") == Some("two")));
    }
    opened.keeper.wait_idle();
    assert_eq!(opened.keeper.walks(), before, "a turn that asked from memory walked a folder");
    // A call that may look sees by the stamps that nothing changed, and does not walk either.
    assert!(opened.keeper.skills().iter().any(|skill| skill.text("name") == Some("one")));
    assert_eq!(opened.keeper.walks(), before);
}

#[test]
fn a_folder_that_changes_outside_botkins_is_seen_by_the_next_look() {
    let opened = open(Arc::new(bk_skills::Alone));
    let folder = linked(&opened, &["one"]);
    opened.keeper.rescan();
    thread::sleep(Duration::from_millis(30));
    skill(&folder, "later", "added by hand");
    let names = |opened: &Opened| opened.keeper.skills().iter().filter_map(|skill| skill.text("name").map(str::to_owned)).collect::<Vec<_>>();
    assert!(names(&opened).contains(&"later".to_owned()), "a call that may look finds it by the stamp of the folder");
    thread::sleep(Duration::from_millis(30));
    fs::remove_dir_all(folder.join("later")).expect("a removal");
    opened.keeper.rescan();
    let (_, effective) = turn(&opened);
    assert!(!effective.iter().any(|skill| skill.text("name") == Some("later")));
}

#[test]
fn an_edit_is_there_for_the_next_turn() {
    let opened = open(Arc::new(bk_skills::Alone));
    opened.keeper.rescan();
    let (_, before) = turn(&opened);
    assert!(!before.iter().any(|skill| skill.text("name") == Some("mine")));
    opened.keeper.save_skill(&json!({"name": "mine", "description": "d", "instructions": "i"})).expect("a save");
    let (answer, after) = turn(&opened);
    assert!(after.iter().any(|skill| skill.text("name") == Some("mine") && skill.text("source") == Some("shared")), "{after:?}");
    assert!(answer.list("directories").iter().any(|dir| dir.as_str().is_some_and(|dir| dir.ends_with("/data/skills"))));
    opened.keeper.set_skill_enabled(&json!("mine"), false).expect("a switch");
    let (_, off) = turn(&opened);
    assert!(off.iter().any(|skill| skill.text("name") == Some("mine") && skill.get("off") == Some(&json!(true))));
    opened.keeper.remove_skill(&json!("mine")).expect("a removal");
    let (_, gone) = turn(&opened);
    assert!(!gone.iter().any(|skill| skill.text("name") == Some("mine")));
}

#[test]
fn a_stalled_edit_holds_neither_the_state_nor_the_turns() {
    let stall = Arc::new(Stall::default());
    let opened = open(stall.clone());
    linked(&opened, &["one"]);
    opened.keeper.rescan();
    let keeper = opened.keeper.clone();
    let stalled = thread::Builder::new()
        .name("stalled".into())
        .spawn(move || keeper.save_skill(&json!({"name": "slow", "description": "d", "instructions": "i"})))
        .expect("a thread");
    stall.wait_until_entered();
    // Everything else goes on: the state is asked for to read and to write, a turn is answered, a call that looks is answered.
    let (done, wait) = mpsc::channel();
    let (ws, keeper) = (opened.ws.clone(), opened.keeper.clone());
    thread::spawn(move || {
        drop(ws.write());
        let state = ws.read();
        let bot = bot_of(&state);
        let answer = Integrations::skills_for(&*keeper, &state, &bot, false);
        let effective = keeper.effective_skills(&state, "pip");
        drop(state);
        let listed = keeper.skills();
        done.send((answer, effective, listed)).expect("the test is waiting");
    });
    let (answer, effective, listed) = wait.recv_timeout(Duration::from_secs(5)).expect("the other calls were held up by the stalled edit");
    assert!(answer.list("directories").len() >= 2);
    assert!(effective.iter().any(|skill| skill.text("name") == Some("one")));
    assert!(listed.iter().any(|skill| skill.text("name") == Some("one")));
    assert!(!effective.iter().any(|skill| skill.text("name") == Some("slow")), "the edit has not been made yet");
    stall.release();
    assert!(stalled.join().expect("the thread ended").is_ok());
    let (_, after) = turn(&opened);
    assert!(after.iter().any(|skill| skill.text("name") == Some("slow")), "the edit is there once it ended");
}

#[test]
fn what_another_writer_changed_while_an_edit_was_in_flight_is_kept() {
    let stall = Arc::new(Stall::default());
    let opened = open(stall.clone());
    opened.keeper.rescan();
    let keeper = opened.keeper.clone();
    let stalled = thread::Builder::new()
        .name("stalled".into())
        .spawn(move || keeper.save_skill(&json!({"name": "slow", "description": "d", "instructions": "i", "bots": ["pip"]})))
        .expect("a thread");
    stall.wait_until_entered();
    // While it waits, something else switches a skill off for the bot, in a part that the edit does not change.
    opened.ws.write().bot_mut("pip").expect("a bot").extra.insert("mcpOff".into(), json!(["server"]));
    stall.release();
    stalled.join().expect("the thread ended").expect("a save");
    let state = opened.ws.read();
    let row = state.bot("pip").expect("a bot");
    assert_eq!(row.extra.get("mcpOff"), Some(&json!(["server"])));
}

#[test]
fn a_skill_is_written_whole_or_not_at_all_and_through_a_link_as_before() {
    let opened = open(Arc::new(bk_skills::Alone));
    opened.keeper.save_skill(&json!({"name": "mine", "description": "d", "instructions": "first"})).expect("a save");
    let file = opened.keeper.skills_folder().join("mine/SKILL.md");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).expect("a mode");
    opened.keeper.save_skill(&json!({"original": "mine", "name": "mine", "description": "d", "instructions": "second"})).expect("a save");
    assert!(fs::read_to_string(&file).expect("a file").contains("second"));
    assert_eq!(fs::metadata(&file).expect("a file").permissions().mode() & 0o777, 0o600, "the mode of the file is kept");
    let names: Vec<String> = fs::read_dir(file.parent().expect("a folder"))
        .expect("a listing")
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, vec!["SKILL.md".to_owned()], "no file of the write is left behind");
    // A link is written through, as `writeFileSync` does: the file it points to has the new text and the link is still a link.
    let elsewhere = opened.dir.path().join("elsewhere.md");
    fs::write(&elsewhere, "old").expect("a file");
    fs::remove_file(&file).expect("a removal");
    symlink(&elsewhere, &file).expect("a link");
    opened.keeper.save_skill(&json!({"original": "mine", "name": "mine", "description": "d", "instructions": "third"})).expect("a save");
    assert!(fs::symlink_metadata(&file).expect("a link").file_type().is_symlink());
    assert!(fs::read_to_string(&elsewhere).expect("a file").contains("third"));
}

#[test]
fn a_turn_does_not_make_a_missing_folder_the_keeper_does() {
    let opened = open(Arc::new(bk_skills::Alone));
    opened
        .keeper
        .save_learned_skill("pip", &json!({"name": "fine", "description": "d", "instructions": "i", "at": "2026-12-01T00:00:00.000Z", "updatedAt": 1}))
        .expect("a save");
    let folder = opened.keeper.learned_skill_directory("pip").expect("a folder");
    fs::remove_dir_all(&folder).expect("a removal");
    opened.keeper.rescan();
    let state = opened.ws.read();
    let answer = Integrations::skills_for(&*opened.keeper, &state, &bot_of(&state), false);
    drop(state);
    assert!(!folder.exists(), "the turn made a folder");
    assert!(!answer.list("directories").iter().any(|dir| dir.as_str() == Some(&*folder.to_string_lossy())), "{answer}");
    opened.keeper.wait_idle();
    assert!(folder.join("fine/SKILL.md").is_file(), "the keeper made the folder on its own thread");
    let state = opened.ws.read();
    let answer = Integrations::skills_for(&*opened.keeper, &state, &bot_of(&state), false);
    assert!(answer.list("directories").iter().any(|dir| dir.as_str() == Some(&*folder.to_string_lossy())), "{answer}");
}
