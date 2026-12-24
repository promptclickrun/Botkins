//! Working notes in a project (desktop/test/notes.test.mjs): what the person and a bot leave in a
//! project, and what follows when the project goes.

mod common;

use bk_base::{Json, Value, json};
use bk_core::ToolSource;
use bk_projects::notes::{NOTE_MAX, NoteTools, watched_turn};
use common::World;

async fn made(world: &World) -> (String, String) {
    let id = world.call("createProject", vec![json!({ "name": "Launch" })]).await.unwrap().as_str().unwrap().to_owned();
    let chat = world.chat_of("b1");
    world.call("setChatProject", vec![chat.as_str().into(), id.as_str().into()]).await.unwrap();
    (id, chat)
}

fn parsed(text: String) -> Value {
    serde_json::from_str(&text).expect("json")
}

#[tokio::test(flavor = "multi_thread")]
async fn which_turns_the_person_is_part_of() {
    let world = World::new(&[("b1", "Nova")]);
    let chat = world.chat_of("b1");
    let turn = world.turn(&chat, "b1", Some("hello"));
    let state = world.ws.read();
    let (chat_row, run) = (state.chat(&chat).unwrap().clone(), turn.run(&state, Clone::clone).unwrap());
    assert!(watched_turn(Some(&chat_row), Some(&run)));
    let mut task_run = run.clone();
    task_run.task_id = Some("t".into());
    assert!(!watched_turn(Some(&chat_row), Some(&task_run)));
    let mut panel_run = run;
    panel_run.panel_id = Some("p".into());
    assert!(!watched_turn(Some(&chat_row), Some(&panel_run)));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_leaves_notes_in_its_project_and_the_person_reads_and_resolves_them() {
    let world = World::new(&[("b1", "Nova")]);
    let (project, chat) = made(&world).await;
    let source = NoteTools { notes: world.feature.notes.clone() };
    let turn = world.turn(&chat, "b1", Some("go"));
    let tools = source.tools(&world.ws, &turn);
    assert_eq!(tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>(), ["note_add", "note_list", "note_resolve"]);
    let note = parsed(
        world
            .run_tool(&tools, &turn, "note_add", json!({ "kind": "finding", "text": "  Vendor B has no EU region.\nChecked their status page.  " }))
            .await
            .unwrap(),
    );
    assert_eq!(note.text("kind"), Some("finding"));
    assert_eq!(note.text("text"), Some("Vendor B has no EU region. Checked their status page."));
    assert!(!note.has("unattended"), "the person is there");
    let id = note.text("id").unwrap().to_owned();
    assert!(id.starts_with("n_") && id.len() == 12, "{id}");
    let again = parsed(
        world.run_tool(&tools, &turn, "note_add", json!({ "kind": "finding", "text": "Vendor B has no EU region. Checked their status page." })).await.unwrap(),
    );
    assert_eq!((again.text("id"), again.text("note")), (Some(id.as_str()), Some("Already noted.")));
    for (args, why) in [
        (json!({ "kind": "rumor", "text": "x" }), "kind is one of finding, decision, blocker, handoff"),
        (json!({ "kind": "finding", "text": "   " }), "Give the note"),
        (json!({ "kind": "finding", "text": "x".repeat(NOTE_MAX + 1) }), "under 600 characters"),
    ] {
        let error = world.run_tool(&tools, &turn, "note_add", args).await.unwrap_err();
        assert!(error.to_string().contains(why), "{error}");
    }
    let listed = parsed(world.run_tool(&tools, &turn, "note_list", json!({})).await.unwrap());
    assert_eq!(listed.list("notes").iter().filter_map(|note| note.text("id")).collect::<Vec<_>>(), [id.as_str()]);
    // The person's notebook shows it, and the person's own note joins it.
    let saved = world.call("saveProjectNote", vec![project.as_str().into(), json!({ "kind": "decision", "text": "Go with vendor A." })]).await.unwrap();
    let book = world.call("projectNotebook", vec![project.as_str().into()]).await.unwrap();
    assert_eq!(book.list("notes").len(), 2, "{book}");
    let resolved = world.call("resolveProjectNote", vec![project.as_str().into(), id.as_str().into(), "Done".into()]).await.unwrap();
    assert_eq!(resolved.text("id"), Some(id.as_str()), "{resolved}");
    let removed = world.call("deleteNote", vec![saved.text("id").unwrap().into()]).await.unwrap();
    assert_eq!(removed.as_str(), saved.text("id"));
    assert!(world.refused("deleteNote", vec![saved.text("id").unwrap().into()]).await.to_lowercase().contains("note"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_with_no_project_or_task_is_told_so_and_a_removed_project_takes_its_notes() {
    let world = World::new(&[("b1", "Nova")]);
    let source = NoteTools { notes: world.feature.notes.clone() };
    let loose = world.chat_of("b1");
    let turn = world.turn(&loose, "b1", Some("go"));
    let tools = source.tools(&world.ws, &turn);
    let error = world.run_tool(&tools, &turn, "note_add", json!({ "kind": "finding", "text": "Lost" })).await.unwrap_err();
    assert!(error.to_string().contains("belongs to a task or a project"), "{error}");
    let (project, _) = made(&world).await;
    world.call("saveProjectNote", vec![project.as_str().into(), json!({ "kind": "blocker", "text": "Waiting on legal." })]).await.unwrap();
    assert_eq!(world.call("projectNotebook", vec![project.as_str().into()]).await.unwrap().list("notes").len(), 1);
    world.call("removeProject", vec![project.as_str().into()]).await.unwrap();
    let count: i64 = world.ws.store().with(|conn| conn.query_row("select count(*) from notes", [], |row| row.get(0))).unwrap();
    assert_eq!(count, 0, "a note of a removed project, with no task, is gone");
}
