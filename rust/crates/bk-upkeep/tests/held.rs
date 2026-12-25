//! A save of memory reads the stores and writes its files while the state is free. With the state it goes by what is there then,
//! and all of it is made or none.

use std::{
    fs,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bk_base::{Json, JsonMut, Value, json};
use bk_core::{Headless, Opening, Workspace};
use bk_memory::{erase::erase_tiered_entry, live::Live};
use bk_spaces::hooks::{Hooks, Returning};
use bk_state::Bot;
use bk_upkeep::{
    feed::FeedHooks,
    links::{Links, Policy},
    runner::{Options, Upkeep},
    staging::{
        Cx, Gate,
        ledger::{append_ledger_row, read_ledger},
        locks::Locks,
        promote::{Outcome, Promote, promote_staged},
        recover::recover_staging,
        stage::{Staged, stage_change_set},
        undo::undo_promote,
    },
};
use tokio_util::sync::CancellationToken;

const BOT: &str = "bot_abcd1234";
const OTHER: &str = "bot_efgh5678";
const OWNER: &str = "@owner";
const WORLD: &str = "memory/@owner/bank/world.jsonl";
const BEFORE: &str = "- Lives in a house with a garden\n";
const AFTER: &str = "- Lives in a house with a garden\n- Likes green tea\n";

struct Open;
impl Gate for Open {
    fn enabled_for(&self, _: &bk_state::State, _: Option<&str>, _: Option<&str>) -> bool {
        true
    }
}

/// Learning is on, until the epoch moves on.
#[derive(Default)]
struct Learning(AtomicI64);
impl Policy for Learning {
    fn enabled(&self) -> bool {
        true
    }
    fn epoch(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

struct World {
    ws: Arc<Workspace>,
    links: Links,
    learning: Arc<Learning>,
    _dir: tempfile::TempDir,
}

fn memory() -> String {
    format!("memory/{BOT}/MEMORY.md")
}

fn entry(id: &str, text: &str) -> Value {
    json!({
        "v": 1, "id": id, "kind": "world", "text": text, "confidence": 0.5, "sensitivity": "normal", "by": "upkeep:memory", "bots": [BOT],
        "source": {"type": "import", "importId": "import-1", "provider": "chatgpt"}, "createdAt": 1_000, "observedAt": 1_000, "updatedAt": 1_000,
    })
}

fn old_row(n: usize) -> Value {
    json!({"promoteId": format!("prm_old_{n}"), "runId": format!("old-{n}"), "passId": "memory", "at": n, "status": "promoted", "summary": "x".repeat(400)})
}

impl World {
    /// Two bots, a memory, a bank, and ledgers of this many bytes.
    fn new(ledger: usize) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        for id in [BOT, OTHER] {
            ws.write().bots_mut().push(Bot { id: id.into(), name: id.into(), ..Bot::default() });
        }
        let learning = Arc::new(Learning::default());
        let world = Self { ws, links: Links { policy: learning.clone(), ..Links::default() }, learning, _dir: dir };
        world.put(&memory(), BEFORE);
        world.put(WORLD, &format!("{}\n", entry("mem_first", "The garden has an apple tree")));
        world.put(&format!("memory/{OTHER}/traces.jsonl"), &format!("{}\n", json!({"id": "trc_other", "text": "Something else"})));
        let mut rows = String::new();
        for n in 0.. {
            let row = format!("{}\n", old_row(n));
            if rows.len() + row.len() > ledger {
                break;
            }
            rows.push_str(&row);
        }
        for scope in [BOT, OWNER] {
            world.put(&format!("memory/{scope}/upkeep.jsonl"), &rows);
        }
        world
    }

    fn put(&self, path: &str, text: &str) {
        let file = self.ws.dir().join(path);
        fs::create_dir_all(file.parent().expect("a folder")).expect("made");
        fs::write(file, text).expect("written");
    }

    fn read(&self, path: &str) -> String {
        fs::read_to_string(self.ws.dir().join(path)).unwrap_or_default()
    }

    fn cx(&self) -> Cx<'_> {
        Cx { ws: &self.ws, links: &self.links, gate: &Open, host_key: "" }
    }

    /// A run that adds a line to the bot's memory and an entry to the owner's bank.
    fn staged(&self) -> Staged {
        let set = json!({
            "passId": "memory", "botId": BOT, "scopes": ["bot", "owner"], "startedAt": 1_000, "model": "m", "summary": "Remember the tea",
            "targets": [
                {"path": memory(), "content": AFTER},
                {"path": WORLD, "op": "jsonl-append", "ops": {"append": [entry("mem_second", "The tea is kept in the kitchen")]}},
            ],
        });
        stage_change_set(&self.cx(), &set).expect("staged")
    }

    /// A run that only adds a line to the bot's memory.
    fn adds(&self, line: &str) -> Staged {
        let set = json!({
            "passId": "memory", "botId": BOT, "scopes": ["bot", "owner"], "startedAt": 1_000,
            "targets": [{"path": memory(), "content": format!("{BEFORE}- {line}\n")}],
        });
        stage_change_set(&self.cx(), &set).expect("staged")
    }

    fn promote(&self, run: &Staged, at: &(dyn Fn(&str) -> bool + Send + Sync)) -> bk_base::Result<Outcome> {
        promote_staged(&self.cx(), &run.run_dir, &Promote { fault: Some(at), now: Some(5_000), ..Promote::default() })
    }

    /// The rows of a scope's ledger that aren't old, newest first, as their status.
    fn new_rows(&self, scope: &str) -> Vec<String> {
        let rows = read_ledger(self.ws.dir(), scope, 0, false).expect("a ledger");
        rows.iter()
            .filter(|row| !row.text("runId").unwrap_or_default().starts_with("old-"))
            .map(|row| row.text("status").unwrap_or_default().to_owned())
            .collect()
    }

    fn old_rows(&self, scope: &str) -> usize {
        read_ledger(self.ws.dir(), scope, 0, true).expect("a ledger").iter().filter(|row| row.text("runId").is_some_and(|run| run.starts_with("old-"))).count()
    }

    fn bank(&self) -> Vec<String> {
        self.read(WORLD).lines().map(|line| serde_json::from_str::<Value>(line).expect("an entry").text("id").unwrap_or_default().to_owned()).collect()
    }

    /// Nothing is left of a run, wherever it was made ready.
    fn nothing_is_left(&self) {
        let mut left = Vec::new();
        files_in(self.ws.dir(), &mut left);
        left.retain(|file| file.contains("/staging/") && !file.contains("/quarantine/") || file.contains("/ready/") || file.ends_with(".tmp"));
        assert_eq!(left, Vec::<String>::new());
    }
}

fn files_in(folder: &Path, found: &mut Vec<String>) {
    for file in fs::read_dir(folder).into_iter().flatten().flatten() {
        if file.path().is_dir() { files_in(&file.path(), found) } else { found.push(file.path().to_string_lossy().replace('\\', "/")) }
    }
}

fn never(_: &str) -> bool {
    false
}

/// A megabyte of ledger is read and written, and every file is synced, but not while everyone waits.
#[cfg(debug_assertions)]
#[tokio::test]
async fn nothing_slow_is_done_while_the_state_is_held() {
    use bk_upkeep::staging::paths::slow_while_held;

    let world = World::new(1_000_000);
    let old = world.old_rows(BOT);
    assert!(old > 1_500, "{old} rows");
    let run = world.staged();
    let before = slow_while_held();
    let outcome = world.promote(&run, &never).expect("promoted");
    assert_eq!(slow_while_held() - before, 0, "a save");
    assert_eq!(outcome.status, "promoted", "{outcome:?}");
    assert_eq!(world.read(&memory()), AFTER);
    assert_eq!(world.bank(), ["mem_first", "mem_second"]);
    let id = outcome.promote_id.expect("an id");
    assert_eq!(world.read(&format!("memory/{BOT}/.undo/{id}/{}", memory())), BEFORE);
    for scope in [BOT, OWNER] {
        assert_eq!((world.new_rows(scope), world.old_rows(scope)), (vec!["promoted".to_owned()], old), "{scope}");
    }
    world.nothing_is_left();

    // One that is refused: a line of the memory is gone.
    let set = json!({"passId": "memory", "botId": BOT, "scopes": ["bot", "owner"], "startedAt": 2_000, "targets": [{"path": memory(), "content": "- Else\n"}]});
    let run = stage_change_set(&world.cx(), &set).expect("staged");
    let before = slow_while_held();
    let outcome = world.promote(&run, &never).expect("refused");
    assert_eq!(slow_while_held() - before, 0, "a save that is refused");
    assert_eq!(outcome.status, "rejected", "{outcome:?}");
    assert_eq!(world.new_rows(OWNER), ["rejected", "promoted"]);
    world.nothing_is_left();

    let before = slow_while_held();
    undo_promote(&world.cx(), &Locks::new(), Some(BOT), &Value::from(id.as_str()), 6_000).await.expect("undone");
    assert_eq!(slow_while_held() - before, 0, "an undo");
    assert_eq!(world.read(&memory()), BEFORE);
    let second: Value = serde_json::from_str(world.read(WORLD).lines().last().expect("an entry")).expect("JSON");
    assert_eq!(second.at("tombstone").text("reason"), Some("undone"));
    for scope in [BOT, OWNER] {
        assert_eq!((world.new_rows(scope), world.old_rows(scope)), (vec!["undone".to_owned(), "rejected".into(), "promoted".into()], old), "{scope}");
    }
    assert!(undo_promote(&world.cx(), &Locks::new(), Some(BOT), &Value::from(id.as_str()), 7_000).await.is_err());
    world.nothing_is_left();
    assert!(!world.ws.dir().join("upkeep/staging/ready").exists());

    // What a crash left half done is finished at the next start.
    let world = World::new(1_000_000);
    assert!(world.promote(&world.staged(), &|point| point == "after-target:0").is_err());
    let before = slow_while_held();
    recover_staging(&world.cx(), &Locks::new(), 6_000).await.expect("recovered");
    assert_eq!(slow_while_held() - before, 0, "a start after a crash");
    assert_eq!(world.bank(), ["mem_first", "mem_second"]);
}

/// Wherever a save is cut off, the next start has all of it or nothing, and one row for it.
#[tokio::test]
async fn a_save_that_is_cut_off_is_made_or_not() {
    let points = [
        ("ready", false),
        ("after-undo-backup", false),
        ("after-promote-journal", true),
        ("after-target:0", true),
        ("after-target:1", true),
        ("before-ledger", true),
        ("after-ledger", true),
    ];
    for (cut, made) in points {
        let world = World::new(10_000);
        let old = world.old_rows(BOT);
        let run = world.staged();
        assert!(world.promote(&run, &|point| point == cut).is_err(), "{cut}");
        // A host that is killed doesn't tidy up what it had made ready.
        world.put("upkeep/staging/ready/prm_killed/0-MEMORY.md", "- Half a");
        recover_staging(&world.cx(), &Locks::new(), 6_000).await.expect("recovered");
        assert_eq!(world.read(&memory()), if made { AFTER } else { BEFORE }, "{cut}");
        assert_eq!(world.bank().len(), if made { 2 } else { 1 }, "{cut}");
        for scope in [BOT, OWNER] {
            assert_eq!((world.new_rows(scope).len(), world.old_rows(scope)), (usize::from(made), old), "{cut}: {scope}");
        }
        world.nothing_is_left();
    }
}

/// What others write after the files were made ready is there before the save, and stays.
#[test]
fn what_changes_in_between_counts() {
    // Another row in each ledger, alone and with another entry in the bank.
    for entry_too in [false, true] {
        let world = World::new(10_000);
        let (dir, old) = (world.ws.dir().to_owned(), world.old_rows(BOT));
        let meanwhile = |point: &str| {
            if point == "ready" {
                for scope in [BOT, OWNER] {
                    append_ledger_row(&dir, scope, &json!({"promoteId": "undo-idea", "runId": "idea", "status": "undone"})).expect("a row");
                }
                if entry_too {
                    let bank = dir.join(WORLD);
                    let text = format!("{}{}\n", fs::read_to_string(&bank).expect("the bank"), entry("mem_between", "The kitchen is blue"));
                    fs::write(bank, text).expect("written");
                }
            }
            false
        };
        let outcome = world.promote(&world.staged(), &meanwhile).expect("promoted");
        assert_eq!(outcome.status, "promoted", "{outcome:?}");
        let bank: &[&str] = if entry_too { &["mem_first", "mem_between", "mem_second"] } else { &["mem_first", "mem_second"] };
        assert_eq!(world.bank(), bank);
        for scope in [BOT, OWNER] {
            assert_eq!((world.new_rows(scope), world.old_rows(scope)), (vec!["promoted".to_owned(), "undone".into()], old), "{scope}");
        }
        let id = outcome.promote_id.expect("an id");
        assert_eq!(world.read(&format!("memory/{BOT}/.undo/{id}/{WORLD}")).lines().count(), bank.len() - 1, "the copy is of what was there");
        world.nothing_is_left();
    }

    // The person changes the memory: their words stay, and the rest of the run is made.
    let world = World::new(10_000);
    let file = world.ws.dir().join(memory());
    let theirs = "- Lives in a flat now\n";
    let meanwhile = |point: &str| {
        if point == "ready" {
            fs::write(&file, theirs).expect("written");
        }
        false
    };
    let outcome = world.promote(&world.staged(), &meanwhile).expect("promoted");
    assert_eq!(world.read(&memory()), theirs);
    assert_eq!(world.bank().len(), 2);
    assert_eq!(outcome.ledger_row.expect("a row").list("changes")[1].text("rebased"), Some("skipped"));
    world.nothing_is_left();

    // The person has a text erased, in another store: the save doesn't bring it back.
    let world = World::new(10_000);
    let traces = world.ws.dir().join(format!("memory/{OTHER}/traces.jsonl"));
    let meanwhile = |point: &str| {
        if point == "ready" {
            fs::write(&traces, format!("{}\n", json!({"id": "trc_other", "text": "Likes green tea", "tombstone": {"reason": "erased"}}))).expect("written");
        }
        false
    };
    let outcome = world.promote(&world.staged(), &meanwhile).expect("refused");
    assert_eq!((outcome.ok, outcome.status.as_str()), (false, "rejected"), "{outcome:?}");
    assert_eq!((world.read(&memory()), world.bank().len()), (BEFORE.to_owned(), 1));
    assert_eq!(world.new_rows(OWNER), ["rejected"]);
    world.nothing_is_left();

    // The same run is in the ledger by now: it isn't made twice.
    let world = World::new(10_000);
    let (dir, run) = (world.ws.dir().to_owned(), world.staged());
    let same = json!({"promoteId": "prm_same", "runId": run.manifest.at("runId"), "status": "promoted"});
    let meanwhile = |point: &str| {
        if point == "ready" {
            append_ledger_row(&dir, BOT, &same).expect("a row");
        }
        false
    };
    assert_eq!(world.promote(&run, &meanwhile).expect("known").status, "duplicate");
    assert_eq!((world.read(&memory()), world.new_rows(OWNER).len()), (BEFORE.to_owned(), 0));
    world.nothing_is_left();

    // Learning is turned off: nothing is written, not even a row.
    let world = World::new(10_000);
    let learning = world.learning.clone();
    let meanwhile = |point: &str| {
        if point == "ready" {
            learning.0.fetch_add(1, Ordering::SeqCst);
        }
        false
    };
    let outcome = world.promote(&world.staged(), &meanwhile).expect("stopped");
    assert_eq!(outcome.status, "stopped");
    assert_eq!((world.read(&memory()), world.bank().len(), world.new_rows(BOT).len()), (BEFORE.to_owned(), 1, 0));
    world.nothing_is_left();
}

/// An erase in between takes the text out of what was staged and made ready too, and the save doesn't bring it back. A file that
/// was touched isn't used.
#[test]
fn an_erase_in_between_is_complete() {
    let world = World::new(10_000);
    let holding = |part: &str| {
        let mut files = Vec::new();
        files_in(&world.ws.dir().join(part), &mut files);
        files.retain(|file| String::from_utf8_lossy(&fs::read(file).unwrap_or_default()).contains("green tea"));
        files
    };
    // The line isn't the erased text, it has it in it: only the staged file itself shows that something was erased.
    let run = world.adds("Likes green tea in the morning");
    let erase = |point: &str| {
        if point == "ready" {
            assert_eq!(holding("upkeep/staging").len(), 2, "staged, and beside its place");
            let state = world.ws.read();
            let file = |bot: &str| world.ws.dir().join(format!("memory/{bot}/MEMORY.md"));
            erase_tiered_entry(&Live::new(&world.ws, &state), &file, &json!({"text": "Likes green tea"}), 4_000).expect("erased");
            assert_eq!(holding("upkeep/staging"), Vec::<String>::new());
        }
        false
    };
    let outcome = world.promote(&run, &erase).expect("refused");
    assert_eq!((outcome.ok, outcome.reason.as_deref()), (false, Some("staged-hash-mismatch")), "{outcome:?}");
    assert_eq!(world.read(&memory()), BEFORE);
    assert_eq!(holding("memory"), Vec::<String>::new());
    world.nothing_is_left();

    // Somebody writes or removes the files that were made ready: none of them is used, and the save is the same.
    for removed in [false, true] {
        let world = World::new(10_000);
        let ready = world.ws.dir().join("upkeep/staging/ready");
        let ledger = format!("memory/{BOT}/upkeep.jsonl");
        let before = world.read(&ledger);
        let touch = |point: &str| {
            if point == "ready" {
                let mut files = Vec::new();
                files_in(&ready, &mut files);
                assert!(files.len() > 4, "{files:?}");
                for file in files {
                    if removed { fs::remove_file(file) } else { fs::write(file, "touched") }.expect("touched");
                }
            }
            false
        };
        let outcome = world.promote(&world.staged(), &touch).expect("promoted");
        assert_eq!(outcome.status, "promoted", "{outcome:?}");
        assert_eq!((world.read(&memory()), world.bank()), (AFTER.to_owned(), vec!["mem_first".to_owned(), "mem_second".into()]));
        assert!(world.read(&ledger).starts_with(&before));
        for scope in [BOT, OWNER] {
            assert_eq!(world.new_rows(scope), ["promoted"], "{scope}");
        }
        let id = outcome.promote_id.expect("an id");
        assert_eq!(world.read(&format!("memory/{BOT}/.undo/{id}/{}", memory())), BEFORE);
        world.nothing_is_left();
    }
}

/// A full ledger moves aside with every row it has, and a run in it is still known.
#[test]
fn a_full_ledger_moves_aside() {
    let world = World::new(1024 * 1024);
    let (old, text) = (world.old_rows(BOT), world.read(&format!("memory/{BOT}/upkeep.jsonl")));
    let outcome = world.promote(&world.staged(), &never).expect("promoted");
    assert_eq!(outcome.status, "promoted", "{outcome:?}");
    assert_eq!(world.read(&format!("memory/{BOT}/upkeep.1.jsonl")), text);
    assert_eq!(world.read(&format!("memory/{BOT}/upkeep.jsonl")).lines().count(), 1);
    assert_eq!(world.old_rows(BOT), old);

    let run = |id: &str| {
        let mut set = json!({"passId": "memory", "botId": BOT, "scopes": ["bot"], "startedAt": 3_000, "targets": [{"path": memory(), "content": format!("{AFTER}- And cake\n")}]});
        set.put("runId", id);
        stage_change_set(&world.cx(), &set).expect("staged")
    };
    assert_eq!(world.promote(&run("old-0"), &never).expect("known").status, "duplicate");
    assert_eq!(world.promote(&run("new"), &never).expect("promoted").status, "promoted");
}

/// An idea that upkeep retired, and the bot's ledger that says so.
fn with_an_idea(ledger: usize) -> (World, FeedHooks) {
    let world = World::new(ledger);
    let op = json!({"kind": "board-retire", "id": "idea_1", "promotedUpdatedAt": 9, "inverse": {"status": "open", "retiredAt": null, "retiredReason": null}});
    append_ledger_row(world.ws.dir(), BOT, &json!({"promoteId": "prm_idea", "runId": "ideas-1", "status": "promoted", "workspaceOps": [op]})).expect("a row");
    let idea = json!({"id": "idea_1", "kind": "idea", "botId": BOT, "title": "Plant a tree", "status": "retired", "retiredReason": "task_done", "retiredAt": 9, "updatedAt": 9});
    *world.ws.write().key_mut("board") = json!([idea]);
    let hooks = FeedHooks { upkeep: Upkeep::new(&world.ws, Links::default(), Options { timer: false, ..Options::default() }) };
    (world, hooks)
}

fn back(world: &World, hooks: &FeedHooks) -> Box<dyn Returning> {
    hooks.returning(&world.ws.snapshot(), "idea_1", 5_000, Some("owner")).expect("ready")
}

fn idea(world: &World) -> Value {
    world.ws.read().key("board").as_array().expect("a board")[0].clone()
}

/// The person opens a retired idea: the ledger is read and written, but not while everyone waits.
#[tokio::test]
async fn a_retired_idea_comes_back_with_a_row_in_the_ledger() {
    let (world, hooks) = with_an_idea(900_000);
    let old = world.old_rows(BOT);
    let mut returning = back(&world, &hooks);
    #[cfg(debug_assertions)]
    let before = bk_upkeep::staging::paths::slow_while_held();
    assert!(returning.make(&mut world.ws.write()).expect("made"));
    #[cfg(debug_assertions)]
    assert_eq!(bk_upkeep::staging::paths::slow_while_held() - before, 0);
    drop(returning);
    let open = json!({"id": "idea_1", "kind": "idea", "botId": BOT, "title": "Plant a tree", "status": "open", "updatedAt": 5_000, "autoRetirePaused": true, "by": "owner"});
    assert_eq!(idea(&world), open);
    let rows = read_ledger(world.ws.dir(), BOT, 2, false).expect("a ledger");
    assert_eq!((rows[0].text("status"), rows[0].text("runId"), rows[0].text("reason")), (Some("undone"), Some("ideas-1"), Some("undid prm_idea")));
    assert_eq!(rows[0].list("workspaceOps")[0].at("inverse"), &json!({"status": "retired", "retiredAt": 9, "retiredReason": "task_done"}));
    assert_eq!((world.new_rows(BOT).len(), world.old_rows(BOT)), (2, old));
    world.nothing_is_left();
    // It is open now, and stays as it is.
    assert!(!back(&world, &hooks).make(&mut world.ws.write()).expect("nothing to do"));
    assert_eq!((idea(&world), world.new_rows(BOT).len()), (open, 2));
}

#[tokio::test]
async fn what_changes_before_an_idea_comes_back_counts() {
    // Another row in the ledger: both are kept.
    let (world, hooks) = with_an_idea(10_000);
    let mut returning = back(&world, &hooks);
    append_ledger_row(world.ws.dir(), BOT, &json!({"promoteId": "prm_other", "runId": "other", "status": "rejected"})).expect("a row");
    assert!(returning.make(&mut world.ws.write()).expect("made"));
    drop(returning);
    assert_eq!(world.new_rows(BOT), ["undone", "rejected", "promoted"]);
    world.nothing_is_left();

    // It was opened and retired again: the newer retirement counts.
    let (world, hooks) = with_an_idea(10_000);
    let mut returning = back(&world, &hooks);
    let op = json!({"kind": "board-retire", "id": "idea_1", "promotedUpdatedAt": 20, "inverse": {"status": "open", "retiredAt": null, "retiredReason": null}});
    append_ledger_row(world.ws.dir(), BOT, &json!({"promoteId": "prm_again", "runId": "ideas-2", "status": "promoted", "workspaceOps": [op]})).expect("a row");
    world.ws.write().key_mut("board").as_array_mut().expect("a board")[0].put("updatedAt", 20);
    assert!(returning.make(&mut world.ws.write()).expect("made"));
    drop(returning);
    assert_eq!(read_ledger(world.ws.dir(), BOT, 1, false).expect("a ledger")[0].text("reason"), Some("undid prm_again"));

    // Another change of the idea is refused, and a ledger that can't be written to leaves the idea as it was.
    for (later, said) in [(true, "A later change touched this item."), (false, "")] {
        let (world, hooks) = with_an_idea(10_000);
        let mut returning = back(&world, &hooks);
        let ledger = format!("memory/{BOT}/upkeep.jsonl");
        let before = world.read(&ledger);
        if later {
            world.ws.write().key_mut("board").as_array_mut().expect("a board")[0].put("updatedAt", 10);
        } else {
            fs::remove_file(world.ws.dir().join(&ledger)).expect("removed");
            fs::create_dir(world.ws.dir().join(&ledger)).expect("a folder in its place");
        }
        let was = idea(&world);
        let error = returning.make(&mut world.ws.write()).expect_err("refused").to_string();
        drop(returning);
        assert!(error.contains(said), "{error}");
        assert_eq!(idea(&world), was);
        assert!(!later || world.read(&ledger) == before);
        world.nothing_is_left();
    }
}

/// A host that dies leaves the ledger and the idea whole, and the idea can still be opened.
#[tokio::test]
async fn a_crash_while_an_idea_comes_back_leaves_it_whole() {
    let (world, hooks) = with_an_idea(10_000);
    let ledger = format!("memory/{BOT}/upkeep.jsonl");
    let (was, before) = (idea(&world), world.read(&ledger));
    // It dies when the longer ledger is written beside its place: nothing is cleaned up.
    std::mem::forget(back(&world, &hooks));
    let mut ready = Vec::new();
    files_in(&world.ws.dir().join("upkeep/staging/ready"), &mut ready);
    assert_eq!(ready.len(), 1, "{ready:?}");
    recover_staging(&world.cx(), &Locks::new(), 6_000).await.expect("recovered");
    assert_eq!((idea(&world), world.read(&ledger)), (was.clone(), before));
    world.nothing_is_left();

    // It dies when the row is there and the idea isn't saved yet: the idea is retired still.
    assert!(back(&world, &hooks).make(&mut world.ws.write()).expect("made"));
    *world.ws.write().key_mut("board") = json!([was]);
    recover_staging(&world.cx(), &Locks::new(), 6_000).await.expect("recovered");
    assert_eq!(idea(&world).text("status"), Some("retired"));
    assert!(back(&world, &hooks).make(&mut world.ws.write()).expect("made"));
    assert_eq!((idea(&world).text("status"), world.new_rows(BOT)), (Some("open"), vec!["undone".to_owned(), "undone".into(), "promoted".into()]));
    world.nothing_is_left();
}

/// A text that is erased in between stays erased, and a file that was touched isn't used.
#[tokio::test]
async fn an_erase_while_an_idea_comes_back_is_complete() {
    let (world, hooks) = with_an_idea(10_000);
    let ledger = format!("memory/{BOT}/upkeep.jsonl");
    // A row with a text of its own, as an erase looks for in every copy.
    append_ledger_row(world.ws.dir(), BOT, &json!({"promoteId": "prm_tea", "runId": "tea", "status": "rejected", "text": "Likes green tea"})).expect("a row");
    world.put(&memory(), AFTER);
    let mut returning = back(&world, &hooks);
    {
        let state = world.ws.read();
        let file = |bot: &str| world.ws.dir().join(format!("memory/{bot}/MEMORY.md"));
        erase_tiered_entry(&Live::new(&world.ws, &state), &file, &json!({"text": "Likes green tea"}), 4_000).expect("erased");
    }
    let before = world.read(&ledger);
    let mut ready = Vec::new();
    files_in(&world.ws.dir().join("upkeep/staging/ready"), &mut ready);
    assert!(ready.len() == 1 && !fs::read_to_string(&ready[0]).expect("the copy").contains("green tea"), "it is erased from the copy too");
    assert!(returning.make(&mut world.ws.write()).expect("made"));
    drop(returning);
    assert!(!world.read(&memory()).contains("green tea"));
    // The ledger itself is as the erase left it, with one row more.
    let after = world.read(&ledger);
    assert!(after.starts_with(&before), "the copy that was touched took its place");
    assert_eq!(after.lines().count(), before.lines().count() + 1);
    world.nothing_is_left();
}
