//! Replays the golden vectors of the per-session state files (`harness/botkins-context.mjs`), and the behaviour of
//! the registry around them: what is written when, with which permissions, and what is swept.
mod common;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    fs,
    path::Path,
    time::{Duration, SystemTime},
};

use bk_gateway::BotkinsContexts;
use common::{golden, same};
use serde_json::{Value, json};

fn read_dir_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> =
        fs::read_dir(dir).expect("the folder").map(|entry| entry.expect("an entry").file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

#[test]
fn state_files_read_and_write_as_in_js() {
    for case in golden("context-files") {
        let dir = tempfile::tempdir().expect("a folder");
        let bridge = if case.get("index").is_some() { "botkins-0001" } else { "botkins-0002" };
        fs::write(dir.path().join(format!("{bridge}.json")), case["file"].as_str().unwrap_or("")).expect("the file");
        let contexts = BotkinsContexts::new(256, Some(dir.path()));
        let state = contexts.state(bridge).expect("a state");
        contexts.keep(bridge, true);
        let state = state.lock().expect("the state");
        let got = json!({
            "file": case["file"],
            "written": fs::read_to_string(dir.path().join(format!("{bridge}.json"))).expect("the file written"),
            "images": state.images.evicted.iter().collect::<Vec<_>>(),
            "lastAt": state.last_at,
            "resultsAtSweep": state.results_at_sweep,
        });
        let mut want = json!({"file": case["file"], "written": case["written"], "images": case["images"], "lastAt": case["lastAt"], "resultsAtSweep": case["resultsAtSweep"]});
        want["lastAt"] = want["lastAt"].clone();
        same(&case, &got, &want);
    }
}

#[test]
fn only_safe_bridge_names_get_files() {
    for case in golden("context-names") {
        let dir = tempfile::tempdir().expect("a folder");
        let contexts = BotkinsContexts::new(256, Some(dir.path()));
        let bridge = case["bridge"].as_str().unwrap_or("");
        let state = contexts.state(bridge);
        if let Some(state) = &state {
            state.lock().expect("the state").cleared.insert("c".to_owned(), "s".to_owned());
        }
        contexts.keep(bridge, true);
        same(&case, &json!({"bridge": bridge, "state": state.is_some(), "files": read_dir_names(dir.path())}), &case);
    }
}

#[test]
fn meter_lines() {
    let contexts = BotkinsContexts::default();
    let make = |line: &'static str| move || Some(line.to_owned());
    let mut steps = golden("context-meter").into_iter();
    let mut next = || steps.next().expect("a step");
    let check = |step: Value, got: Option<String>| same(&step, &json!(got), &step["o"]);
    check(next(), contexts.meter_line("", "id", Some(&make("line"))));
    check(next(), contexts.meter_line("b", "", Some(&make("line"))));
    check(next(), contexts.meter_line("b", "id", None));
    check(next(), contexts.meter_line("b", "id", Some(&make("first"))));
    check(next(), contexts.meter_line("b", "id", Some(&make("second"))));
    check(next(), contexts.meter_line("b", "id", None));
    check(next(), contexts.meter_line("b", "id2", Some(&|| None)));
    check(next(), contexts.meter_line("b", "id3", Some(&|| Some(String::new()))));
    // JS refuses a line that is not text (here a number); Rust's callback can only give text or nothing.
    next();
    check(next(), contexts.meter_line("b", "id2", Some(&make("later"))));
    for index in 0..2100 {
        let line = format!("line {index}");
        contexts.meter_line("b", &format!("n{index}"), Some(&move || Some(line.clone())));
    }
    let step = next();
    let held = contexts.get("b").expect("the state");
    let meter = &held.lock().expect("the state").meter;
    let has: Vec<bool> = ["id", "n99", "n100", "n2099"].iter().map(|key| meter.contains_key(*key)).collect();
    let got = json!({"size": meter.len(), "first": meter.keys().next(), "last": meter.keys().last(), "has": has});
    same(&step, &got, &step["o"]);
}

fn state_of(contexts: &BotkinsContexts, bridge: &str) -> bk_gateway::context::SharedState {
    contexts.state(bridge).expect("a state")
}

#[test]
fn files_are_private_and_whole() {
    let parent = tempfile::tempdir().expect("a folder");
    let dir = parent.path().join("contexts");
    let contexts = BotkinsContexts::new(256, Some(&dir));
    #[cfg(unix)]
    assert_eq!(fs::metadata(&dir).expect("the folder made").permissions().mode() & 0o777, 0o700);
    state_of(&contexts, "botkins-1").lock().expect("state").cleared.insert("c1".to_owned(), "[stub]".to_owned());
    contexts.keep("botkins-1", true);
    let file = dir.join("botkins-1.json");
    #[cfg(unix)]
    assert_eq!(fs::metadata(&file).expect("the file").permissions().mode() & 0o777, 0o600);
    assert_eq!(fs::read_to_string(&file).expect("text"), r#"{"v":1,"lastAt":0,"resultsAtSweep":null,"images":[],"cleared":[["c1","[stub]"]],"meter":[]}"#);
    assert_eq!(read_dir_names(&dir), ["botkins-1.json"], "no temporary file is left");
}

#[test]
fn a_restart_reads_the_state_back() {
    let dir = tempfile::tempdir().expect("a folder");
    {
        let contexts = BotkinsContexts::new(256, Some(dir.path()));
        let state = state_of(&contexts, "botkins-1");
        {
            let mut held = state.lock().expect("state");
            held.cleared.insert("c1".to_owned(), "[one]".to_owned());
            held.images.evicted.insert("m:abc:1".to_owned());
            held.last_at = 1_700_000_000_000;
            held.results_at_sweep = Some(3);
        }
        contexts.keep("botkins-1", true);
    }
    let contexts = BotkinsContexts::new(256, Some(dir.path()));
    let state = state_of(&contexts, "botkins-1");
    let held = state.lock().expect("state");
    assert_eq!(held.cleared.get("c1").map(String::as_str), Some("[one]"));
    assert!(held.images.evicted.contains("m:abc:1"));
    assert_eq!((held.last_at, held.results_at_sweep), (1_700_000_000_000, Some(3)));
}

#[test]
fn a_one_off_session_is_never_written() {
    let dir = tempfile::tempdir().expect("a folder");
    let contexts = BotkinsContexts::new(256, Some(dir.path()));
    contexts.set("botkins-1", json!({"temporary": true}));
    state_of(&contexts, "botkins-1").lock().expect("state").cleared.insert("c1".to_owned(), "s".to_owned());
    contexts.keep("botkins-1", true);
    contexts.meter_line("botkins-1", "c1", Some(&|| Some("line".to_owned())));
    contexts.flush_all();
    assert!(read_dir_names(dir.path()).is_empty());
}

#[test]
fn deleting_a_session_removes_its_file() {
    let dir = tempfile::tempdir().expect("a folder");
    let contexts = BotkinsContexts::new(256, Some(dir.path()));
    state_of(&contexts, "botkins-1");
    contexts.keep("botkins-1", true);
    assert_eq!(read_dir_names(dir.path()), ["botkins-1.json"]);
    contexts.delete("botkins-1");
    assert!(read_dir_names(dir.path()).is_empty());
    assert!(contexts.get("botkins-1").is_none());
}

#[test]
fn the_time_of_a_request_waits_to_be_written() {
    let dir = tempfile::tempdir().expect("a folder");
    let contexts = BotkinsContexts::new(256, Some(dir.path()));
    state_of(&contexts, "botkins-1").lock().expect("state").last_at = 5;
    // Only the time changed: nothing is written yet (a timer, or the stop of the app, writes it).
    contexts.keep("botkins-1", false);
    assert!(read_dir_names(dir.path()).is_empty());
    // Not due for another half minute.
    contexts.flush(bk_base::now_ms());
    assert!(read_dir_names(dir.path()).is_empty());
    contexts.flush_all();
    assert!(fs::read_to_string(dir.path().join("botkins-1.json")).expect("written").contains(r#""lastAt":5"#));
}

#[tokio::test]
async fn a_timer_writes_what_is_due() {
    let dir = tempfile::tempdir().expect("a folder");
    let contexts = BotkinsContexts::new(256, Some(dir.path()));
    state_of(&contexts, "botkins-1");
    contexts.later("botkins-1", 30);
    assert!(read_dir_names(dir.path()).is_empty());
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(read_dir_names(dir.path()), ["botkins-1.json"]);
}

#[test]
fn the_least_recently_used_goes_from_memory_with_its_write_first() {
    let dir = tempfile::tempdir().expect("a folder");
    let contexts = BotkinsContexts::new(2, Some(dir.path()));
    state_of(&contexts, "botkins-1");
    contexts.keep("botkins-1", false);
    state_of(&contexts, "botkins-2");
    assert!(read_dir_names(dir.path()).is_empty());
    state_of(&contexts, "botkins-3");
    assert!(contexts.get("botkins-1").is_none());
    assert_eq!(read_dir_names(dir.path()), ["botkins-1.json"], "what waited is written as it goes");
    state_of(&contexts, "botkins-2");
    state_of(&contexts, "botkins-4");
    assert!(contexts.get("botkins-3").is_none(), "using a session keeps it");
}

#[test]
fn a_folder_that_went_is_made_again() {
    let parent = tempfile::tempdir().expect("a folder");
    let dir = parent.path().join("contexts");
    let contexts = BotkinsContexts::new(256, Some(&dir));
    state_of(&contexts, "botkins-1");
    fs::remove_dir_all(&dir).expect("removed");
    contexts.keep("botkins-1", true);
    assert_eq!(read_dir_names(&dir), ["botkins-1.json"]);
}

#[test]
fn a_file_nobody_wrote_for_a_month_is_swept() {
    let dir = tempfile::tempdir().expect("a folder");
    let old = dir.path().join("botkins-old.json");
    let new = dir.path().join("botkins-new.json");
    fs::write(&old, "{}").expect("old");
    fs::write(&new, "{}").expect("new");
    let long_ago = SystemTime::now() - Duration::from_secs(31 * 86_400);
    fs::File::options().write(true).open(&old).expect("open").set_modified(long_ago).expect("aged");
    let contexts = BotkinsContexts::default();
    assert_eq!(contexts.sweep(30.0, bk_base::now_ms()), 0, "no folder, nothing swept");
    contexts.keep_in(dir.path());
    assert_eq!(read_dir_names(dir.path()), ["botkins-new.json"], "setting the folder sweeps it");
    let contexts = BotkinsContexts::new(256, Some(dir.path()));
    assert_eq!(contexts.sweep(30.0, bk_base::now_ms() + 31 * 86_400_000), 1);
    assert!(read_dir_names(dir.path()).is_empty());
}

#[test]
fn the_oldest_cleared_results_go_past_the_limit() {
    let dir = tempfile::tempdir().expect("a folder");
    let contexts = BotkinsContexts::new(256, Some(dir.path()));
    let state = state_of(&contexts, "botkins-1");
    {
        let mut held = state.lock().expect("state");
        for index in 0..4005 {
            held.cleared.insert(format!("c{index}"), "s".to_owned());
        }
    }
    contexts.keep("botkins-1", true);
    let held = state.lock().expect("state");
    assert_eq!((held.cleared.len(), held.cleared.keys().next().map(String::as_str)), (4000, Some("c5")), "memory and file agree");
    let written: Value = serde_json::from_str(&fs::read_to_string(dir.path().join("botkins-1.json")).expect("file")).expect("json");
    assert_eq!(written["cleared"].as_array().map(Vec::len), Some(4000));
}

#[test]
fn nothing_is_kept_without_a_folder() {
    let contexts = BotkinsContexts::default();
    let state = state_of(&contexts, "botkins-1");
    state.lock().expect("state").cleared.insert("c".to_owned(), "s".to_owned());
    contexts.keep("botkins-1", true);
    contexts.flush_all();
    assert!(state_of(&contexts, "botkins-1").lock().expect("state").cleared.contains_key("c"));
    assert!(contexts.state("").is_none());
}
