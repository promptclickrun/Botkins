//! The golden scenarios of the record store of session-prompts.mjs: files in a folder, and what each
//! operation leaves there.

use std::{
    fs,
    path::PathBuf,
    time::{Duration, UNIX_EPOCH},
};

use bk_base::{Json, Map, Value, now_ms};
use bk_talk::session_prompts::{RECORD_DAYS, SessionPrompts, digest};
use serde_json::json;

use crate::common::*;

const NOW: i64 = 1_800_000_000_000;
const DAY: i64 = 86_400_000;

fn file_of(dir: &std::path::Path, key: &str) -> PathBuf {
    dir.join(format!("{}.json", &digest(&Value::String(key.to_owned()))[..32]))
}

fn set_time(path: &std::path::Path, ms: i64) {
    let handle = fs::OpenOptions::new().write(true).open(path).expect("a file to age");
    handle.set_modified(UNIX_EPOCH + Duration::from_millis(ms as u64)).expect("a time");
}

fn record(value: &Value) -> Map {
    value.as_object().cloned().unwrap_or_default()
}

/// The mode of a file or folder. Windows has none, and there it is not compared.
fn mode_of(path: &std::path::Path) -> u32 {
    #[cfg(unix)]
    {
        std::os::unix::fs::PermissionsExt::mode(&fs::metadata(path).expect("there").permissions()) & 0o777
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        0
    }
}

fn play(scene: &Value) -> Value {
    let temp = tempfile::tempdir().expect("a temporary folder");
    let dir = (!scene.truthy("memoryOnly")).then(|| temp.path().join("records"));
    let mut store = SessionPrompts::new(dir.clone());
    let matcher = |op: &Value| {
        let (field, equals) = (op.text("field").unwrap_or_default().to_owned(), op.at("equals").clone());
        move |record: &Map| record.get(&field) == Some(&equals)
    };
    let mut rets = Vec::new();
    for op in scene.at("ops").as_array().into_iter().flatten() {
        let key = op.at("key").as_str().unwrap_or_default();
        let ret: Value = match op.at("op").as_str().unwrap_or_default() {
            "set" => Value::Object(store.set(key, record(op.at("record")), op.truthy("temporary")).clone()),
            "get" => store.get(key).map_or(Value::Null, |held| Value::Object(held.clone())),
            "save" => {
                if op.at("record").is_object() {
                    store.save_record(key, &record(op.at("record")))
                } else {
                    store.save(key)
                }
                Value::Null
            }
            "used" => {
                store.used(key);
                Value::Null
            }
            "stale" => {
                store.stale(key);
                Value::Null
            }
            "delete" => {
                store.delete(key);
                Value::Null
            }
            "stale_where" => {
                store.stale_where(&matcher(op));
                Value::Null
            }
            "forget" => {
                store.forget(&matcher(op));
                Value::Null
            }
            "age" => {
                set_time(&file_of(dir.as_ref().expect("a folder"), key), NOW - op.at("days").as_i64().unwrap_or(0) * DAY);
                Value::Null
            }
            "age_name" => {
                set_time(&dir.as_ref().expect("a folder").join(op.at("name").as_str().unwrap_or_default()), NOW - op.at("days").as_i64().unwrap_or(0) * DAY);
                Value::Null
            }
            "sweep" => {
                let now = if op.at("now").as_str() == Some("real") { now_ms() } else { op.at("now").as_i64().unwrap_or(NOW) };
                store.sweep(op.at("days").as_f64().unwrap_or(RECORD_DAYS), now).into()
            }
            "restart" => {
                store = SessionPrompts::new(dir.clone());
                Value::Null
            }
            "raw" => {
                let dir = dir.as_ref().expect("a folder");
                fs::create_dir_all(dir).expect("a folder");
                fs::write(dir.join(op.at("name").as_str().unwrap_or_default()), op.at("text").as_str().unwrap_or_default()).expect("a file");
                Value::Null
            }
            "unlink" => {
                let _ = fs::remove_file(file_of(dir.as_ref().expect("a folder"), key));
                Value::Null
            }
            "set_many" => {
                for i in 0..op.at("count").as_u64().unwrap_or(0) {
                    let held = record(
                        &json!({ "chatId": format!("c{}", i % 3), "botId": "b1", "basis": "basis-1", "parts": { "asking": "ask text" }, "told": { "asking": "ask text" }, "tools": [{ "name": "bash", "description": "d" }], "routes": { "srv": "botkins" } }),
                    );
                    store.set(&format!("k{i}"), held, false);
                }
                Value::Null
            }
            "mutate" => {
                if let Some(held) = store.get(key) {
                    for (field, value) in record(op.at("patch")) {
                        held.insert(field, value);
                    }
                }
                Value::Null
            }
            other => panic!("unknown op {other}"),
        };
        rets.push(ret);
    }
    let mut files = Vec::new();
    let mut dir_mode = Value::Null;
    if let Some(dir) = dir.as_ref().filter(|dir| dir.exists()) {
        dir_mode = mode_of(dir).into();
        let mut names: Vec<String> = fs::read_dir(dir).expect("a folder").flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            let path = dir.join(&name);
            let mode = mode_of(&path);
            files.push(json!({ "name": name, "mode": mode, "text": if scene.truthy("count") { Value::Null } else { fs::read_to_string(&path).expect("text").into() } }));
        }
    }
    let count = files.len();
    let files: Vec<Value> = if scene.truthy("count") { Vec::new() } else { files };
    json!({ "rets": rets, "count": count, "dirMode": dir_mode, "files": files })
}

/// Windows has no modes, and what the JavaScript reads of one is the recording system's: they are not compared there.
fn without_modes(answer: &mut Value) {
    if cfg!(unix) {
        return;
    }
    let Some(answer) = answer.as_object_mut() else { return };
    answer.shift_remove("dirMode");
    for file in answer.get_mut("files").and_then(Value::as_array_mut).into_iter().flatten() {
        if let Some(file) = file.as_object_mut() {
            file.shift_remove("mode");
        }
    }
}

#[test]
fn store() {
    replay_seen("store", &[], without_modes, |f, a| match f {
        "store" => ok(play(&a[0])),
        other => panic!("unknown case {other}"),
    });
}
