//! Pruning a workspace: what it takes, what it leaves, what it says and what a crash leaves.

mod common;

use std::{fs, io::Read, sync::Arc};

use bk_base::{Json, Value};
use bk_care::prune::{Extra, Keeps, NoKeeps, Phase, Pruner, run_from_json, trim_run, whole_run};
use bk_state::{Chat, Doc, Docs, State};
use common::{DAY, World, open, run};
use flate2::read::GzDecoder;
use parking_lot::Mutex;
use serde_json::json;

const NOW: i64 = 1_800_000_000_000;

fn asked(now: i64) -> Extra {
    Extra { now, ..Extra::asked() }
}

fn archive(path: &str) -> Value {
    let mut text = String::new();
    GzDecoder::new(fs::File::open(path).expect("an archive")).read_to_string(&mut text).expect("gzip");
    serde_json::from_str(&text).expect("json")
}

async fn old_world() -> World {
    let world = World::new();
    world
        .put(vec![
            run("new1", "c1", NOW - DAY, "Done"),
            run("old1", "c1", NOW - 60 * DAY, "Done"),
            run("old2", "c1", NOW - 61 * DAY, "Done"),
            run("only", "c2", NOW - 90 * DAY, "Done"),
            run("work", "c3", NOW - 80 * DAY, "Working"),
            run("old3", "c3", NOW - 70 * DAY, "Done"),
        ])
        .await;
    world
}

fn steps_of(world: &World, id: &str) -> Vec<Value> {
    world.ws.read().run(id).map(|run| run.steps.iter().map(|step| Value::Object(step.to_map())).collect()).unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dry_run_says_what_it_would_do_and_changes_nothing() {
    let world = old_world().await;
    let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
    let out = pruner.prune(Some(&json!({"keepRuns": 1, "dryRun": true})), asked(NOW)).await.unwrap().unwrap();
    assert_eq!(out.at("dryRun"), &json!(true));
    assert_eq!(out.at("trimmedCount"), &json!(2));
    assert!(out.text("archivePath").unwrap().ends_with(".json.gz"));
    assert!(!world.data().join("archive").exists());
    assert_eq!(steps_of(&world, "old1")[0].at("input").as_str().map(str::len), Some(2000));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_trim_keeps_the_runs_and_drops_their_payloads_after_an_archive() {
    let world = old_world().await;
    let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
    let out = pruner.prune(Some(&json!({"keepRuns": 1})), asked(NOW)).await.unwrap().unwrap();
    // old1 and old2: the newest run of every chat, and the Working run, are left alone
    assert_eq!(out.at("affectedCount"), &json!(out.at("trimmedCount")));
    let path = out.text("archivePath").unwrap().to_owned();
    let kept = archive(&path);
    assert_eq!(kept.at("count"), &json!(kept.list("runs").len()));
    assert_eq!(kept.at("version"), &json!(1));
    assert_eq!(kept.at("mode"), &json!("trim"));
    for id in ["old1", "old2"] {
        let steps = steps_of(&world, id);
        assert_eq!(steps.len(), 2);
        assert!(steps[0].get("input").is_none() && steps[0].get("progress").is_none());
        assert_eq!(steps[0].text("name"), Some("Read"));
    }
    // the newest run of each chat and the running one stay whole
    assert_eq!(steps_of(&world, "new1")[0].at("input").as_str().map(str::len), Some(2000));
    assert_eq!(steps_of(&world, "only")[0].at("input").as_str().map(str::len), Some(2000));
    assert_eq!(steps_of(&world, "work")[0].at("input").as_str().map(str::len), Some(2000));
    // and the database says the same
    let rows =
        world.ws.store().query("SELECT COUNT(*) FROM run_steps WHERE run_id IN ('old1','old2') AND (input IS NOT NULL OR output IS NOT NULL)", &[]).unwrap();
    assert_eq!(rows[0][0], json!(0));
    let archived: Vec<&str> = kept.list("runs").iter().filter_map(|run| run.text("id")).collect();
    assert!(archived.contains(&"old1") && archived.contains(&"old2"));
    assert!(kept.list("runs")[0].at("steps")[0].at("input").is_string());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delete_takes_the_runs_away_and_the_cache_rows_before_the_cutoff() {
    let world = old_world().await;
    world
        .ws
        .store()
        .execute(
            "INSERT INTO cache_windows (chat_id, run_id, provider, model, at) VALUES ('c1', 'old1', 'p', 'm', ?1), ('c1', 'new1', 'p', 'm', ?2)",
            &[json!(NOW - 100 * DAY), json!(NOW - DAY)],
        )
        .unwrap();
    let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
    let out = pruner.prune(Some(&json!({"keepRuns": 0, "mode": "delete"})), asked(NOW)).await.unwrap().unwrap();
    assert_eq!(out.at("deletedCount"), &json!(2));
    let ids: Vec<String> = world.ws.read().runs().iter().map(|run| run.id.clone()).collect();
    assert_eq!(ids, ["new1", "only", "work", "old3"]);
    let rows = world.ws.store().query("SELECT COUNT(*) FROM runs", &[]).unwrap();
    assert_eq!(rows[0][0], json!(4));
    let rows = world.ws.store().query("SELECT COUNT(*) FROM cache_windows", &[]).unwrap();
    assert_eq!(rows[0][0], json!(1));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_waiting_message_protects_its_chat_and_stops_an_automatic_prune() {
    let world = old_world().await;
    {
        let mut state = world.ws.write();
        *state.key_mut("pendingMessages") = json!({"c1": [{"text": "wait"}]});
    }
    let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
    let out = pruner.prune(Some(&json!({"keepRuns": 0, "dryRun": true})), asked(NOW)).await.unwrap().unwrap();
    // every run of c1 is protected, and the others are the newest of their chats or running
    assert_eq!(out.at("trimmedCount"), &json!(0));
    let quiet = pruner.prune(None, Extra { idle_only: true, ..asked(NOW) }).await.unwrap();
    assert!(quiet.is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_at_any_point_leaves_a_workspace_that_opens() {
    let world = old_world().await;
    let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
    let copies = Arc::new(Mutex::new(Vec::new()));
    let (data, base) = (world.data(), world.dir.path().to_path_buf());
    let seen = copies.clone();
    pruner.watching(move |phase| {
        let at = base.join(format!("crash-{phase:?}"));
        fs::create_dir_all(&at).unwrap();
        for entry in fs::read_dir(&data).unwrap().flatten() {
            if entry.path().is_file() {
                fs::copy(entry.path(), at.join(entry.file_name())).unwrap();
            }
        }
        seen.lock().push((phase, at));
    });
    pruner.prune(Some(&json!({"keepRuns": 1})), asked(NOW)).await.unwrap();
    let copies = copies.lock().clone();
    assert!(copies.iter().any(|(phase, _)| *phase == Phase::Archived));
    for (phase, at) in copies {
        let ws = open(&at);
        let count = ws.read().runs().len();
        assert_eq!(count, 6, "{phase:?}");
        let old = ws.read().run("old1").map(|run| run.steps.iter().filter(|step| step.input.is_some()).count()).unwrap_or(99);
        // before the change the run is whole, after it, trimmed: never half of each
        assert!(old == 2 || old == 0, "{phase:?}: {old}");
    }
    let _ = run_from_json(json!({}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_step_edited_while_the_archive_is_written_is_neither_trimmed_nor_deleted() {
    for mode in ["trim", "delete"] {
        let world = old_world().await;
        let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
        let ws = world.ws.clone();
        // Only the output of one step changes: the number of steps and the run's own row stay as they were.
        pruner.watching(move |phase| {
            if phase == Phase::Archived {
                let mut state = ws.write();
                let run = state.run_mut("old1").expect("a run");
                run.steps.get_mut(0).expect("a step").output = Some("EDITED AFTER THE ARCHIVE".into());
            }
        });
        let out = pruner.prune(Some(&json!({"keepRuns": 1, "mode": mode})), asked(NOW)).await.unwrap().unwrap();
        assert!(out.at("affectedCount").as_i64().unwrap() >= 1, "{mode}: the others were pruned");
        let kept = world.ws.read().run("old1").map(|run| run.steps.iter().filter_map(|step| step.output.clone()).collect::<Vec<_>>());
        assert_eq!(kept, Some(vec!["EDITED AFTER THE ARCHIVE".to_owned()]), "{mode}: the edited run is left whole");
        // And a workspace opened from what is on disk has it too.
        world.ws.store().flush().await.unwrap();
        let copy = world.dir.path().join(format!("reopened-{mode}"));
        fs::create_dir_all(&copy).unwrap();
        for entry in fs::read_dir(world.data()).unwrap().flatten() {
            if entry.path().is_file() {
                fs::copy(entry.path(), copy.join(entry.file_name())).unwrap();
            }
        }
        let reopened = open(&copy);
        let outputs = reopened.read().run("old1").map(|run| run.steps.iter().filter_map(|step| step.output.clone()).collect::<Vec<_>>());
        assert_eq!(outputs, Some(vec!["EDITED AFTER THE ARCHIVE".to_owned()]), "{mode}: after a reopen");
    }
}

/// A request in the Inbox that waits for the turn "inbox".
struct Inbox;
impl Keeps for Inbox {
    fn waiting_turns(&self, _: &State) -> Vec<String> {
        vec!["inbox".into()]
    }
}

/// Every reason there is to keep a turn, beside turns that nothing keeps.
#[tokio::test(flavor = "multi_thread")]
async fn each_reason_keeps_its_turn_and_the_others_go() {
    for mode in ["trim", "delete"] {
        let world = World::new();
        let in_chat = |chat: &str, ids: &[&str]| ids.iter().enumerate().map(|(at, id)| run(id, chat, NOW - (60 + at as i64) * DAY, "Done")).collect::<Vec<_>>();
        let mut runs = in_chat("talk", &["newest", "plain", "widget", "chart", "odd", "child", "task", "flow", "output", "check", "inbox", "last"]);
        for run in &mut runs {
            match run.text("id") {
                Some("widget") => run["cards"] = json!([{"id": "a"}, {"id": "b", "widget": {"revision": 1}}]),
                Some("chart") => run["cards"] = json!([{"id": "a", "html": "<p>text</p>"}, {"id": "b", "widget": {"revision": 0}}]),
                Some("odd") => run["cards"] = json!("none"),
                _ => {}
            }
        }
        // A task that is open and a workflow that runs keep their whole chat.
        runs.extend(in_chat("tasked", &["tasked1", "tasked2"]));
        runs.extend(in_chat("flowing", &["flowing1", "flowing2"]));
        world.put(runs).await;
        {
            let mut state = world.ws.write();
            for (id, child) in [("talk", json!([{"id": "w", "runId": "child"}, {"id": "without"}])), ("tasked", json!("none"))] {
                let Value::Object(chat) = json!({"id": id, "botId": "pip", "childWork": child}) else { unreachable!() };
                state.push_chat(Chat::from_map(chat));
            }
            *state.docs_mut(Docs::Tasks) =
                vec![json!({"id": "t1", "status": "done", "chatId": "talk", "runId": "task"}), json!({"id": "t2", "status": "doing", "chatId": "tasked"})];
            *state.docs_mut(Docs::WorkflowRuns) = vec![
                json!({"id": "f1", "status": "done", "steps": {"a": {"runId": "flow", "chatId": "talk"}, "b": {"outputs": {"runId": "output"}}}}),
                json!({"id": "f2", "status": "running", "steps": {"a": {"chatId": "flowing"}}}),
            ];
            *state.docs_mut(Docs::Panels) = vec![json!({"id": "p1", "lastCheck": {"runId": "check"}})];
        }
        let pruner = Pruner::new(&world.ws, Arc::new(Inbox));
        let out = pruner.prune(Some(&json!({"keepRuns": 0, "mode": mode})), asked(NOW)).await.unwrap().unwrap();
        let went: Vec<String> = archive(out.text("archivePath").unwrap()).list("runs").iter().map(|run| run.text("id").unwrap().to_owned()).collect();
        assert_eq!(went, ["plain", "chart", "odd", "last"], "{mode}");
        let state = world.ws.read();
        let whole: Vec<&str> =
            state.runs().iter().filter(|run| run.steps.first().is_some_and(|step| step.input.is_some())).map(|run| run.id.as_str()).collect();
        let kept = ["newest", "widget", "child", "task", "flow", "output", "check", "inbox", "tasked1", "tasked2", "flowing1", "flowing2"];
        assert_eq!(whole, kept, "{mode}: these are as they were");
        assert_eq!(state.runs().len(), if mode == "trim" { 16 } else { 12 });
    }
}

/// Everyone waits while the state is held, and a workspace has tens of thousands of turns with hundreds of thousands of steps, of
/// which nearly all are on disk alone.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread")]
async fn nobody_waits_while_the_steps_of_the_old_turns_are_read() {
    const OLD: i64 = 200;
    for mode in ["trim", "delete"] {
        let world = World::new();
        world.put((0..=OLD).map(|at| run(&format!("r{at}"), "c1", if at == 0 { NOW - DAY } else { NOW - (60 + at) * DAY }, "Done")).collect()).await;
        let store = world.ws.store();
        assert!(!store.rest(&std::collections::HashSet::new()), "the steps are on disk");
        let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
        let (all, held) = (store.step_page_reads(), store.step_page_reads_held());
        for dry in [true, false] {
            let out = pruner.prune(Some(&json!({"keepRuns": 1, "mode": mode, "dryRun": dry})), asked(NOW)).await.unwrap().unwrap();
            assert_eq!(out.at("affectedCount"), &json!(OLD), "{mode} {dry}");
        }
        assert!(store.step_page_reads() >= all + OLD as u64, "they came from disk");
        assert_eq!(store.step_page_reads_held(), held, "{mode}: everyone waited while steps were read");
        // It is done in pieces, and all of it is done.
        let left = if mode == "delete" { 1 } else { OLD as usize + 1 };
        assert_eq!(world.ws.read().runs().len(), left);
        assert!(mode == "delete" || (1..=OLD).all(|at| steps_of(&world, &format!("r{at}")).iter().all(|step| step.at("input").is_null())));
    }
}

/// Everyone waits while a few turns are changed, and what that takes grows with their text: 64 turns can be tens of megabytes.
#[tokio::test(flavor = "multi_thread")]
async fn so_much_text_is_changed_at_a_time() {
    const LIMIT: usize = 4 * 1024 * 1024;
    for mode in ["trim", "delete"] {
        let world = World::new();
        let sizes = [&[1_500_000, 1_500_000, 1_500_000, 6_000_000][..], &[1_000; 70], &[3_000_000]].concat();
        let mut runs = vec![run("newest", "c1", NOW - DAY, "Done")];
        for (at, size) in sizes.iter().enumerate() {
            let mut run = run(&format!("r{at}"), "c1", NOW - (60 + at as i64) * DAY, "Done");
            // What is large is dropped from some and kept in others: it is read and saved either way.
            if at % 2 == 0 {
                run["agents"][0]["result"] = json!("r".repeat(*size));
            } else {
                run["cards"] = json!([{"id": "a", "html": "h".repeat(*size)}]);
            }
            runs.push(run);
        }
        world.put(runs).await;
        let before: Vec<(String, Value)> = world.ws.read().runs().iter().map(|run| (run.id.clone(), whole_run(run))).collect();
        let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
        let (left, groups) = (Arc::new(Mutex::new(before.clone())), Arc::new(Mutex::new(Vec::new())));
        let (ws, seen) = (world.ws.clone(), groups.clone());
        pruner.watching(move |phase| {
            if phase == Phase::Changed {
                let state = ws.read();
                let same = |(id, was): &(String, Value)| state.run(id).is_some_and(|run| whole_run(run) == *was);
                let (same, changed): (Vec<_>, Vec<_>) = left.lock().drain(..).partition(same);
                *left.lock() = same;
                seen.lock().push(changed.iter().map(|(_, was)| was.to_string().len()).collect::<Vec<_>>());
            }
        });
        let out = pruner.prune(Some(&json!({"keepRuns": 1, "mode": mode})), asked(NOW)).await.unwrap().unwrap();
        assert_eq!(out.at("affectedCount"), &json!(sizes.len()), "{mode}");
        let groups = groups.lock().clone();
        assert!(groups.iter().all(|group| group.len() == 1 || group.iter().sum::<usize>() <= LIMIT), "{mode}: {groups:?}");
        assert_eq!(groups.iter().map(Vec::len).collect::<Vec<_>>(), [2, 1, 1, 64, 7], "{mode}: as many as fit, and one that is larger by itself");
        // Each of them is what it would have been in one go, and the newest one is as it was.
        let after: Vec<(String, Value)> = world.ws.read().runs().iter().map(|run| (run.id.clone(), whole_run(run))).collect();
        let wanted = before.iter().enumerate().filter(|(at, _)| *at == 0 || mode == "trim");
        let wanted: Vec<(String, Value)> =
            wanted.map(|(at, (id, was))| (id.clone(), if at == 0 { was.clone() } else { trim_run(was).expect("something to trim").0 })).collect();
        assert!(after == wanted, "{mode}: the same turns, trimmed as before");
        let kept = archive(out.text("archivePath").unwrap());
        assert_eq!(kept.list("runs").len(), sizes.len());
    }
}
