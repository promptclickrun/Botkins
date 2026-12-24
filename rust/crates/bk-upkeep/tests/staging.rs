//! Staging, promoting, undoing and recovering on a real workspace in a temporary folder.

use std::{fs, path::Path, sync::Arc};

use bk_base::{Json, Value, json};
use bk_core::{Headless, Opening, Workspace};
use bk_state::Bot;
use bk_upkeep::{
    links::Links,
    staging::{
        Cx, Gate,
        ledger::read_ledger,
        locks::Locks,
        promote::{Promote, promote_staged},
        recover::recover_staging,
        stage::stage_change_set,
        undo::undo_promote,
    },
};
use tokio_util::sync::CancellationToken;

struct Open;
impl Gate for Open {
    fn enabled_for(&self, _state: &bk_state::State, _bot: Option<&str>, _pass: Option<&str>) -> bool {
        true
    }
}

const BOT: &str = "bot_abcd1234";

fn world() -> (tempfile::TempDir, Arc<Workspace>) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    ws.write().bots_mut().push(Bot { id: BOT.into(), name: "Ada".into(), ..Bot::default() });
    (dir, ws)
}

fn change(path: &str, content: &str) -> Value {
    json!({
        "passId": "memory", "botId": BOT, "scopes": ["bot"], "startedAt": 1_000, "model": "m", "summary": "Remember a thing",
        "targets": [{"path": path, "content": content}],
    })
}

fn memory_path() -> String {
    format!("memory/{BOT}/MEMORY.md")
}

fn read(ws: &Workspace, path: &str) -> String {
    fs::read_to_string(ws.dir().join(path)).unwrap_or_default()
}

#[test]
fn promotes_a_memory_file_and_writes_the_ledger() {
    let (_dir, ws) = world();
    let links = Links::default();
    let cx = Cx { ws: &ws, links: &links, gate: &Open, host_key: "" };
    let staged = stage_change_set(&cx, &change(&memory_path(), "- The person likes tea\n")).expect("staged");
    let outcome = promote_staged(&cx, &staged.run_dir, &Promote { now: Some(5_000), ..Promote::default() }).expect("promoted");
    assert!(outcome.ok, "{outcome:?}");
    assert_eq!(outcome.status, "promoted");
    assert_eq!(read(&ws, &memory_path()), "- The person likes tea\n");
    assert!(!staged.run_dir.exists());
    let rows = read_ledger(ws.dir(), BOT, 0, false).expect("ledger");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].text("status"), Some("promoted"));
    assert_eq!(rows[0].text("summary"), Some("Remember a thing"));
    assert_eq!(rows[0].at("changes").at("0").text("summary"), None);
    assert_eq!(rows[0].list("changes")[0].text("summary"), Some("Created MEMORY.md"));
}

#[test]
fn the_same_run_is_promoted_once() {
    let (_dir, ws) = world();
    let links = Links::default();
    let cx = Cx { ws: &ws, links: &links, gate: &Open, host_key: "" };
    let set = change(&memory_path(), "- A fact\n");
    let first = stage_change_set(&cx, &set).expect("staged");
    assert!(promote_staged(&cx, &first.run_dir, &Promote::default()).expect("promoted").ok);
    let again = stage_change_set(&cx, &set).expect("staged again");
    let outcome = promote_staged(&cx, &again.run_dir, &Promote::default()).expect("second");
    assert_eq!(outcome.status, "duplicate");
}

#[test]
fn removing_a_line_of_memory_is_refused() {
    let (_dir, ws) = world();
    let links = Links::default();
    let cx = Cx { ws: &ws, links: &links, gate: &Open, host_key: "" };
    let path = memory_path();
    fs::create_dir_all(ws.dir().join(format!("memory/{BOT}"))).expect("folder");
    fs::write(ws.dir().join(&path), "- Keep this\n- And this\n").expect("memory");
    let mut set = change(&path, "- Keep this\n");
    set.put_run("second");
    let staged = stage_change_set(&cx, &set).expect("staged");
    let outcome = promote_staged(&cx, &staged.run_dir, &Promote::default()).expect("outcome");
    assert!(!outcome.ok);
    assert_eq!(outcome.status, "rejected");
    assert_eq!(read(&ws, &path), "- Keep this\n- And this\n");
}

trait PutRun {
    fn put_run(&mut self, id: &str);
}
impl PutRun for Value {
    fn put_run(&mut self, id: &str) {
        bk_base::JsonMut::put(self, "runId", id);
    }
}

#[tokio::test]
async fn undo_restores_the_file() {
    let (_dir, ws) = world();
    let links = Links::default();
    let cx = Cx { ws: &ws, links: &links, gate: &Open, host_key: "" };
    let locks = Locks::new();
    let staged = stage_change_set(&cx, &change(&memory_path(), "- Fact\n")).expect("staged");
    let outcome = promote_staged(&cx, &staged.run_dir, &Promote { now: Some(5_000), ..Promote::default() }).expect("promoted");
    let id = outcome.promote_id.expect("an id");
    let undone = undo_promote(&cx, &locks, Some(BOT), &Value::from(id.as_str()), 6_000).await.expect("undone");
    assert_eq!(undone.text("status"), Some("undone"));
    assert!(!Path::new(&ws.dir().join(memory_path())).exists());
    let again = undo_promote(&cx, &locks, Some(BOT), &Value::from(id.as_str()), 7_000).await;
    assert_eq!(again.expect_err("refused").message(), "That upkeep run was already undone.");
}

#[tokio::test]
async fn a_crash_between_the_journal_and_the_write_is_finished_at_start() {
    let (_dir, ws) = world();
    let links = Links::default();
    let cx = Cx { ws: &ws, links: &links, gate: &Open, host_key: "" };
    let staged = stage_change_set(&cx, &change(&memory_path(), "- Fact\n")).expect("staged");
    let crash = |point: &str| point == "after-promote-journal";
    let result = promote_staged(&cx, &staged.run_dir, &Promote { fault: Some(&crash), now: Some(5_000), ..Promote::default() });
    assert!(result.is_err());
    assert!(!ws.dir().join(memory_path()).exists());
    let report = recover_staging(&cx, &Locks::new(), 6_000).await.expect("recovered");
    assert_eq!(report.completed.len(), 1, "{report:?}");
    assert_eq!(read(&ws, &memory_path()), "- Fact\n");
    let rows = read_ledger(ws.dir(), BOT, 0, false).expect("ledger");
    assert_eq!(rows[0].at("recovered"), &Value::Bool(true));
}

#[tokio::test]
async fn a_run_without_a_journal_is_swept() {
    let (_dir, ws) = world();
    let links = Links::default();
    let cx = Cx { ws: &ws, links: &links, gate: &Open, host_key: "" };
    let staged = stage_change_set(&cx, &change(&memory_path(), "- Fact\n")).expect("staged");
    let report = recover_staging(&cx, &Locks::new(), 6_000).await.expect("recovered");
    assert_eq!(report.swept.len(), 1);
    assert!(!staged.run_dir.exists());
}
