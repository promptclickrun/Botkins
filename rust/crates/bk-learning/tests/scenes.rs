//! Replays scripts of calls that the JavaScript ran on a real workspace: what each call answered, and the files that were written.
//! The ids and the clock are the same on both sides, and the ids that differ from run to run are numbered by where they first appear.

mod common;

use std::{fs, path::Path, sync::Arc, sync::LazyLock};

use bk_base::{Json, Map, Value, json::json};
use bk_core::{Feature, Headless, Opening, Registry, Workspace};
use bk_learning::{
    feature::{Config, Learns, install_with},
    policy::Options,
    store::ScoreOptions,
};
use bk_state::{Bot, Chat, Doc, Message, Run, Step};
use regex::Regex;
use tokio_util::sync::CancellationToken;

static IDS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bc[0-9a-z]{8}[0-9a-f]{4}\b|rep_[0-9A-Z]{26}|lrc_[0-9a-z]+_[0-9a-z]{2}[0-9a-f]{6}|\bp[0-9a-z]{8}[0-9a-z]{4}\b").expect("a pattern")
});

/// A hash of a profile line folds in the id of the change, which is different on every run, so only that there is one is compared.
fn hashed(value: &Value) -> Value {
    static HASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b[0-9a-f]{64}\b").expect("a pattern"));
    let text = serde_json::to_string(value).expect("json");
    serde_json::from_str(&HASH.replace_all(&text, "hash")).expect("json again")
}

fn numbered(steps: &[Value]) -> Vec<Value> {
    let mut seen: Vec<String> = Vec::new();
    let plain = serde_json::to_string(steps).expect("json");
    let text = IDS.replace_all(&plain, |found: &regex::Captures| {
        let id = found[0].to_owned();
        let at = seen.iter().position(|known| *known == id).unwrap_or_else(|| {
            seen.push(id);
            seen.len() - 1
        });
        format!("id{}", at + 1)
    });
    serde_json::from_str(&text).expect("json again")
}

fn tree(dir: &Path, only: &[&str]) -> Value {
    fn walk(folder: &Path, root: &Path, only: &[&str], out: &mut Map) {
        let mut names: Vec<_> =
            fs::read_dir(folder).map(|entries| entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).collect()).unwrap_or_default();
        names.sort();
        for path in names {
            if path.is_dir() {
                walk(&path, root, only, out);
            } else {
                let rel = path.strip_prefix(root).map(|rel| rel.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                if only.iter().any(|prefix| rel.starts_with(prefix)) {
                    out.insert(rel, Value::String(fs::read_to_string(&path).unwrap_or_default()));
                }
            }
        }
    }
    let mut out = Map::new();
    walk(dir, dir, only, &mut out);
    Value::Object(out)
}

fn map_of(value: &Value) -> Map {
    value.as_object().cloned().unwrap_or_default()
}

struct Rig {
    dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    learns: Arc<Learns>,
    clock: i64,
}

fn rig(state: &Value, policy: bool) -> Rig {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().into(), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let options = Options { enabled: Some(policy), loaded_in_use: Some(true), ..Options::default() };
    let learns = install_with(&ws, &mut Registry::default(), Config { policy: options, ..Config::default() });
    {
        let mut guard = ws.write();
        // The default of the preferences, which another part of Botkins owns.
        guard.settings_mut()["selfImprovement"] = true.into();
        for bot in state.list("bots") {
            guard.bots_mut().push(Bot::from_map(map_of(bot)));
        }
        for chat in state.list("chats") {
            let mut map = map_of(chat);
            let messages = map.shift_remove("messages");
            let mut chat = Chat::from_map(map);
            for message in messages.iter().flat_map(|messages| messages.as_array().into_iter().flatten()) {
                chat.messages.push(Message::from_map(map_of(message)));
            }
            guard.add_chat(chat);
        }
        for run in state.list("runs") {
            let mut map = map_of(run);
            let steps = map.shift_remove("steps");
            let mut run = Run::from_map(map);
            for step in steps.iter().flat_map(|steps| steps.as_array().into_iter().flatten()) {
                run.steps.push(Step::from_map(map_of(step)));
            }
            guard.add_run(run);
        }
        learns.migrate(&mut guard);
    }
    Rig { dir, ws, learns, clock: 0 }
}

fn nullable(value: Option<String>) -> Value {
    value.map_or(Value::Null, Value::from)
}

fn failed<T>(result: bk_base::Result<T>, then: impl FnOnce(T) -> Value) -> Result<Value, String> {
    result.map(then).map_err(|error| error.message().to_owned())
}

fn step(rig: &mut Rig, op: &str, a: &[Value]) -> Result<Value, String> {
    let (ws, me) = (rig.ws.clone(), rig.learns.climber.clone());
    let text = |at: usize| a.get(at).and_then(Value::as_str).unwrap_or_default().to_owned();
    let int = |at: usize| a.get(at).and_then(Value::as_i64).unwrap_or(0);
    let empty = Value::Null;
    let arg = |at: usize| a.get(at).unwrap_or(&empty).clone();
    match op {
        "clock" => {
            rig.clock = int(0);
            Ok(Value::Null)
        }
        // The script does not repeat which folders it listed: always these two.
        "tree" => Ok(tree(rig.dir.path(), &["hill-climber/", "memory/"])),
        "record" => failed(me.record(&ws, &text(0), &text(1), int(2)), nullable),
        "state" => Ok(me.store().state(&text(0))),
        "signals" => Ok(Value::Array(me.store().signals(&text(0)))),
        "repairs" => Ok(Value::Array(me.store().repairs(&text(0)))),
        "openRepairs" => Ok(Value::Array(me.store().open_repairs(&text(0)))),
        "note" => Ok(Value::from(me.store().open_repairs_note(&text(0), a.get(1).and_then(Value::as_str)))),
        "log" => failed(me.store().log(&text(0), &arg(1), int(2), &arg(3)), |row| row),
        "decide" => failed(me.store().decide(&text(0), &text(1), &text(2), a.get(3).and_then(Value::as_str), int(4), &arg(5)), |row| row),
        "ledger" => Ok(Value::Array(me.store().ledger(&text(0), a.get(1).and_then(Value::as_u64).map_or(usize::MAX, |n| n as usize), None))),
        "score" => {
            let options = arg(1);
            let opts = ScoreOptions {
                now: options.at("now").as_i64().unwrap_or(rig.clock),
                window_days: options.at("windowDays").as_i64().unwrap_or(14),
                min_turns: options.at("minTurns").as_f64().unwrap_or(30.0),
            };
            Ok(Value::Array(me.store().score(&text(0), opts)))
        }
        "pending" => Ok(Value::Array(me.store().pending(&text(0), int(1), None))),
        "markReviewed" => failed(me.store().mark_reviewed(&text(0), int(1)), |row| row),
        "gate" => Ok(me.gate(&ws, &text(0), int(1)).map_or(Value::Null, |plan| {
            let mut out = Map::new();
            out.insert("mode".into(), plan.mode.into());
            out.insert("reasons".into(), json!(plan.reasons));
            if let Some(signal) = plan.signal {
                out.insert("signal".into(), signal);
            }
            out.insert("through".into(), plan.through.into());
            Value::Object(out)
        })),
        "trim" => failed(me.store().trim(&text(0), int(1)), |()| json!(me.store().signals(&text(0)).len())),
        "view" => failed(me.view_at(&ws, &text(0), rig.clock), |view| view),
        "set" => failed(me.set_at(&ws, &text(0), &arg(1), rig.clock), |view| view),
        "digest" => failed(me.digest(&ws, &text(0), &arg(1), &arg(2)), Value::from),
        "settings" => failed(me.settings_of(&ws.read(), &text(0)), |view| view),
        "removeBot" => {
            me.store().remove_bot(&text(0));
            Ok(Value::Null)
        }
        "bot" => {
            let state = ws.read();
            Ok(
                json!({"learning": state.bot(&text(0)).and_then(|bot| bot.extra.get("learning").cloned()).unwrap_or(Value::Null), "settings": state.settings().get("selfImprovement").cloned().unwrap_or(Value::Null)}),
            )
        }
        other => panic!("no such op: {other}"),
    }
}

#[test]
fn scenes_do_what_javascript_did() {
    let scenes: Vec<Value> =
        serde_json::from_str(&fs::read_to_string(format!("{}/tests/golden/scenes.json", env!("CARGO_MANIFEST_DIR"))).expect("the golden")).expect("JSON");
    for scene in &scenes {
        let name = scene.text("scene").unwrap_or_default();
        let mut rig = rig(scene.at("state"), scene.yes("policy"));
        let mut got = Vec::new();
        for want in scene.list("steps") {
            let (op, a) = (want.text("op").unwrap_or_default(), want.list("a"));
            let mut out = Map::new();
            out.insert("op".into(), op.into());
            if want.has("a") {
                out.insert("a".into(), Value::Array(a.to_vec()));
            }
            match step(&mut rig, op, a) {
                Ok(value) => out.insert("r".into(), if op == "clock" { Value::Null } else { value }),
                Err(error) => out.insert("err".into(), error.into()),
            };
            got.push(Value::Object(out));
        }
        let got = numbered(&got);
        let mut bad = Vec::new();
        for (index, (want, got)) in scene.list("steps").iter().map(hashed).zip(got.iter().map(hashed)).enumerate() {
            let (want, got) = (&want, &got);
            // A clock step answers nothing in the script.
            if want.text("op") == Some("clock") {
                continue;
            }
            // The wording of a pattern that does not parse is the engine's own, so only the fact that it failed is compared.
            let pattern_error =
                |row: &Value| row.text("err").is_some_and(|text| text.starts_with("Invalid regular expression") || text.starts_with("Parsing error"));
            if want != got && !(pattern_error(want) && pattern_error(got) && want.at("a") == got.at("a")) {
                bad.push(format!(
                    "step {index} {} {}\n   want {}\n   got  {}",
                    want.text("op").unwrap_or_default(),
                    serde_json::to_string(want.at("a")).unwrap_or_default().chars().take(200).collect::<String>(),
                    serde_json::to_string(want).unwrap_or_default().chars().take(700).collect::<String>(),
                    serde_json::to_string(got).unwrap_or_default().chars().take(700).collect::<String>(),
                ));
            }
        }
        assert_eq!(scene.list("steps").len(), got.len(), "{name}: every step ran");
        assert!(bad.is_empty(), "{name}: {} steps differ:\n{}", bad.len(), bad.iter().take(8).cloned().collect::<Vec<_>>().join("\n"));
    }
}
