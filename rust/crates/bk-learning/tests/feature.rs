//! What the host sees of learning: its calls and who may make them, what it does to old files, a bot that goes, and how a change is judged.

use std::{fs, path::Path, sync::Arc};

use bk_base::{Json, Value, json::json};
use bk_core::{Args, Call, Caller, Feature, Headless, Opening, Registry, Workspace};
use bk_learning::{
    feature::{Config, Learns, install_with},
    policy::Options,
    store::{ScoreOptions, Store},
};
use bk_state::{Bot, Doc};
use tokio_util::sync::CancellationToken;

const DAY: i64 = 86_400_000;
const T0: i64 = 1_699_920_000_000;

fn open(dir: &Path) -> Arc<Workspace> {
    Workspace::open(Opening { dir: dir.into(), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() })
        .expect("a workspace")
}

fn bot(map: Value) -> Bot {
    Bot::from_map(map.as_object().cloned().unwrap_or_default())
}

fn install(ws: &Arc<Workspace>, policy: bool) -> (Arc<Learns>, Registry) {
    let mut registry = Registry::default();
    let options = Options { enabled: Some(policy), loaded_in_use: Some(true), ..Options::default() };
    let learns = install_with(ws, &mut registry, Config { policy: options, ..Config::default() });
    (learns, registry)
}

async fn ask(registry: &Registry, ws: &Arc<Workspace>, method: &str, args: Vec<Value>, caller: Caller) -> bk_base::Result<Value> {
    let call = Call { ws: ws.clone(), method: method.into(), args: Args(args), caller, cancel: CancellationToken::new() };
    registry.dispatch(call).expect("a call that is answered").await
}

fn member() -> Caller {
    Caller { person: "m1".into(), device: None }
}

#[test]
fn the_skills_a_review_reads_are_the_ones_of_the_javascript_host() {
    let skills = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/desktop/skills");
    for name in ["hill-climb-retro", "hill-climb-curate"] {
        let js = fs::read_to_string(skills.join(name).join("SKILL.md")).expect("the JavaScript skill");
        let rs = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("skills").join(format!("{name}.md"))).expect("the Rust skill");
        assert_eq!(js, rs, "{name} was changed on one side only");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_four_calls_are_answered_and_only_for_the_owner() {
    let folder = tempfile::tempdir().expect("a folder");
    let ws = open(folder.path());
    ws.write().bots_mut().push(bot(json!({"id": "pip", "name": "Pip"})));
    let (_learns, registry) = install(&ws, false);
    for method in ["botLearning", "setBotLearning", "learningPolicy", "setLearningPolicy"] {
        assert!(registry.has(method), "{method} is answered");
        let refused = ask(&registry, &ws, method, vec![json!("pip"), json!({"on": false})], member()).await;
        assert!(refused.is_err_and(|error| error.message() == "Only the owner can do that."), "{method} is the owner's");
    }
    let view = ask(&registry, &ws, "botLearning", vec![json!("pip")], Caller::local()).await.expect("the view");
    assert_eq!((view.text("id"), view.yes("on")), (Some("pip"), true));
    let after = ask(&registry, &ws, "setBotLearning", vec![json!("pip"), json!({"on": false})], Caller::local()).await.expect("changed");
    assert!(!after.yes("on"));
    assert_eq!(ws.read().bot("pip").and_then(|bot| bot.extra.get("learning").cloned()), Some(json!({"on": false})));
    let unknown = ask(&registry, &ws, "botLearning", vec![json!("nobody")], Caller::local()).await;
    assert!(unknown.is_err_and(|error| error.message() == "Unknown bot"));
}

#[test]
fn an_old_limit_on_spending_is_dropped_when_the_workspace_opens() {
    let folder = tempfile::tempdir().expect("a folder");
    let ws = open(folder.path());
    let (learns, _registry) = install(&ws, false);
    let mut state = ws.write();
    state.bots_mut().push(bot(json!({"id": "pip", "name": "Pip", "learning": {"on": false, "upkeepLimit": 3, "upkeepCapUsd": 2}})));
    state.settings_mut()["upkeepLimit"] = json!(5);
    learns.migrate(&mut state);
    assert_eq!(state.bot("pip").and_then(|bot| bot.extra.get("learning").cloned()), Some(json!({"on": false})));
    assert!(state.settings().at("upkeepLimit").is_null());
}

#[test]
fn a_bot_that_goes_takes_what_it_learned() {
    let folder = tempfile::tempdir().expect("a folder");
    let ws = open(folder.path());
    let (learns, _registry) = install(&ws, false);
    learns.climber.store().append("pip", &json!({"t": T0, "bot": "pip", "kind": "correction", "key": "k"})).expect("written");
    assert!(folder.path().join("hill-climber/pip").exists());
    learns.bot_goes(&ws, &mut ws.write(), "pip");
    assert!(!folder.path().join("hill-climber/pip").exists());
    assert!(learns.climber.store().signals("pip").is_empty());
}

fn scored(change: Value, before: (&str, i64), after: (&str, i64)) -> Value {
    let folder = tempfile::tempdir().expect("a folder");
    let store = Store::new(folder.path());
    let (key_before, turns_before) = before;
    let (key_after, turns_after) = after;
    let day = |n: i64| T0 + n * DAY;
    let mut turns = serde_json::Map::new();
    // Turns are counted a day at a time; a signal of the day before the change and of the days after it are what is compared.
    for n in -3..0 {
        turns.insert(bk_learning::scoring::day_of(day(n)), json!(turns_before / 3));
    }
    for n in 1..4 {
        turns.insert(bk_learning::scoring::day_of(day(n)), json!(turns_after / 3));
    }
    store.save_state("pip", &json!({"turns": turns})).expect("saved");
    for n in -3..0 {
        if !key_before.is_empty() {
            store.append("pip", &json!({"t": day(n), "bot": "pip", "kind": "correction", "key": key_before})).expect("written");
        }
    }
    for n in 1..4 {
        if !key_after.is_empty() {
            store.append("pip", &json!({"t": day(n), "bot": "pip", "kind": "correction", "key": key_after})).expect("written");
        }
    }
    store.log("pip", &change, day(0), &json!({})).expect("logged");
    let rows = store.score("pip", ScoreOptions { now: day(5), window_days: 14, min_turns: 30.0 });
    rows.into_iter().next().expect("one change scored")
}

fn change() -> Value {
    json!({"target": "AGENTS.md", "change": "- Use metric units", "why": "The owner corrected units.", "evidence": "two corrections", "watch": "metric", "undo": "Remove the line"})
}

#[test]
fn a_change_that_helped_is_kept() {
    let row = scored(change(), ("said:correction:metric-units", 60), ("", 60));
    assert_eq!(row.text("verdict"), Some("keep"));
}

#[test]
fn a_change_that_did_not_help_is_taken_back() {
    let row = scored(change(), ("said:correction:metric-units", 60), ("said:correction:metric-units", 60));
    assert_eq!(row.text("verdict"), Some("revert"));
}

#[test]
fn a_change_with_too_few_turns_since_waits() {
    let row = scored(change(), ("said:correction:metric-units", 60), ("", 9));
    assert_eq!(row.text("verdict"), Some("wait"));
}
