//! The real JavaScript host and this one, given the same steps by the same scripted server: the same answers, the same sentences.
//! `tests/golden/scenario.json` is what the JavaScript said (`tests/scenario.mjs` makes it).

mod support;

use bk_base::{Json, Value, json};
use bk_core::Caller;
use support::World;

/// Gives every id its name in the JavaScript's record, and back.
fn named(value: &Value, ids: &[(&str, &str)]) -> Value {
    match value {
        Value::String(text) => ids.iter().find(|(_, id)| id == text).map_or_else(|| value.clone(), |(name, _)| json!(name)),
        Value::Array(list) => Value::Array(list.iter().map(|item| named(item, ids)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), named(item, ids))).collect()),
        other => other.clone(),
    }
}

fn unnamed(value: &Value, ids: &[(&str, &str)]) -> Value {
    match value {
        Value::String(text) => ids.iter().find(|(name, _)| name == text).map_or_else(|| value.clone(), |(_, id)| json!(id)),
        other => other.clone(),
    }
}

#[tokio::test]
async fn the_views_answer_as_the_javascript_host_does_over_stdio() {
    play(include_str!("golden/scenario.json"), false).await;
}

#[tokio::test]
async fn the_views_answer_as_the_javascript_host_does_over_http() {
    play(include_str!("golden/scenario-http.json"), true).await;
}

async fn play(record: &str, http: bool) {
    let steps: Vec<Value> = serde_json::from_str(record).expect("the record of the JavaScript's run");
    assert!(steps.len() >= 35);
    let world = World::new();
    let id = if http { world.add_http("clock").await } else { world.add("clock", &[]).await };
    world.chat("chat", "run");
    world.chat("other", "run-other");
    let card = world.show(&id, "get_time", json!({"zone": "UTC"}), "chat", "run").await.unwrap();
    let ids = [("CHAT", "chat"), ("OTHER", "other"), ("CARD", card.as_str())];
    for (position, step) in steps.iter().enumerate() {
        if let Some(change) = step.text("set") {
            match change {
                "approval-all" => world.ws.write().chat_mut("chat").expect("the chat").approval = Some("all".into()),
                "bot-off" => world.bot_off(&[id.as_str()]),
                "bot-on" => world.bot_off(&[]),
                "server-removed" => {
                    world.call("removeMcpServer", vec![json!(id)]).await.expect("removed");
                }
                other => panic!("no change called {other}"),
            }
            continue;
        }
        let method = step.text("method").unwrap();
        let args: Vec<Value> = step["args"].as_array().unwrap().iter().map(|arg| unnamed(arg, &ids)).collect();
        let got = world.call_as(method, args, Caller::local()).await;
        let seen = format!("step {position}: {method} {}", step["args"]);
        match (got, step.get("answer"), step.get("error")) {
            (Ok(got), Some(want), _) => {
                let got = named(&got, &ids);
                assert_eq!(&got, want, "{seen}");
                // A page the server sent is handed on as it came: the JavaScript's client library puts its keys in its own order.
                if method != "mcpApps.readResource" {
                    assert_eq!(serde_json::to_string(&got).unwrap(), serde_json::to_string(want).unwrap(), "{seen}: the order of the fields");
                }
            }
            (Err(error), _, Some(want)) => {
                assert_eq!(Some(error.shown()), want.as_str(), "{seen}");
            }
            (other, ..) => panic!("{seen} gave {other:?}"),
        }
    }
    world.close().await;
}
