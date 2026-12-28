//! Replays the golden vectors of the model/engine tool names (`harness/botkins-names.mjs`).
mod common;

use std::sync::{Arc, Mutex};

use bk_gateway::names::{EngineNamer, Observe, bridge_route, is_bridge_name, to_model_names};
use common::{golden, recorded, same};
use serde_json::{Value, json};

#[test]
fn to_model() {
    for case in golden("names-model") {
        let bridge = case["i"]["bridge"].as_str().unwrap_or("");
        let mut body = recorded(&case["i"]["body"]);
        to_model_names(&mut body, bridge, case["i"]["codeMode"] == true);
        same(&case, &json!({"ok": body}), &case["o"]);
    }
}

#[test]
fn replaces_only_the_session_prefix_at_ascii_word_boundaries() {
    let bridge = "botkins-0123456789abcdef";
    let mut body = json!({
        "name": format!("{bridge}_execute"),
        "text": format!("a{bridge}_read _{bridge}_b 2{bridge}_c é{bridge}_d /{bridge}_e botkins-deadbeefdeadbeef_x")
    });
    to_model_names(&mut body, bridge, true);
    assert_eq!(body["name"], "execute");
    assert_eq!(body["text"], format!("a{bridge}_read _{bridge}_b 2{bridge}_c ébotkins_d /botkins_e botkins-deadbeefdeadbeef_x"));
}

#[test]
fn routes() {
    for case in golden("names-route") {
        let (bridge, path) = bridge_route(case["i"].as_str().unwrap_or(""));
        same(&case, &json!({"ok": {"bridge": bridge, "path": path}}), &case["o"]);
    }
}

#[test]
fn bridge_names() {
    for case in golden("names-pattern") {
        same(&case, &json!(is_bridge_name(case["i"].as_str().unwrap_or(""))), &case["o"]);
    }
}

#[test]
fn engine_namer() {
    for case in golden("names-engine") {
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let log = seen.clone();
        let observe: Observe = Box::new(move |data| log.lock().expect("the log").push(data.cloned().unwrap_or(Value::Null)));
        let mut namer = EngineNamer::new(case["i"]["bridge"].as_str().unwrap_or(""), case["i"]["codeMode"] == true, Some(observe));
        namer.set_type(case["i"]["type"].as_str());
        let bytes = case["i"]["text"].as_str().unwrap_or("").as_bytes().to_vec();
        let mut out = Vec::new();
        let mut last = 0;
        let cuts: Vec<usize> = case["i"]["cuts"].as_array().into_iter().flatten().filter_map(Value::as_u64).map(|cut| cut as usize).collect();
        for cut in cuts.iter().copied().chain([bytes.len()]) {
            out.push(namer.push(&bytes[last..cut]));
            last = cut;
        }
        out.push(namer.flush());
        let got = json!({"ok": {"out": out, "seen": *seen.lock().expect("the log")}});
        same(&case, &got, &case["o"]);
    }
}
