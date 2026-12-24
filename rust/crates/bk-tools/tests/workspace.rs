//! A workspace with this crate installed, against what the JavaScript workspace answered to the same calls
//! (tests/scenario.mjs, kept in tests/golden/workspace.json).

mod common;

use bk_base::{Json, Value, js, json};
use bk_core::{Args, Call, Caller};
use common::Fixture;
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().zip(b.iter()).all(|((ka, a), (kb, b))| ka == kb && same(a, b)),
        _ => a == b,
    }
}

/// Times are the clock's, not the workspace's: any positive one is 1.
fn settle(value: &Value, key: &str) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(|item| settle(item, "")).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, value)| (key.clone(), settle(value, key))).collect()),
        Value::Number(number) if number.as_f64().is_some_and(|n| n > 0.0) && (key.ends_with("At") || key == "lastUsed" || key == "time") => json!(1),
        other => other.clone(),
    }
}

fn digest(value: &Value) -> String {
    Sha256::digest(js::stringify(value).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn step(fixture: &Fixture, name: &str, args: &[Value]) -> Result<Value, String> {
    let text = |index: usize| args.get(index).and_then(Value::as_str).unwrap_or_default().to_owned();
    let number = |index: usize| args.get(index).and_then(Value::as_i64).unwrap_or(0);
    let ws = &fixture.ws;
    let mine = &fixture.me;
    let shown = |result: bk_base::Result<bool>| result.map(Value::Bool).map_err(|error| error.message().to_owned());
    match name {
        "@usage" => {
            mine.tools.record_tool_usage(&text(0), &text(1), number(2));
            Ok(Value::Null)
        }
        "@link_connected" => shown(mine.link_wallet_connected(ws)),
        "@link_disconnected" => shown(mine.link_wallet_disconnected(ws)),
        "@copy_bot" => {
            mine.bot_copied(&mut ws.write(), &text(0), &text(1));
            Ok(Value::Null)
        }
        "@delete_bot" => {
            mine.tools.delete_bot_tool_policies(&mut ws.write(), &text(0));
            Ok(Value::Null)
        }
        "@clear_space" => {
            mine.space_deleted(&mut ws.write(), &text(0));
            Ok(Value::Null)
        }
        "@clear_routines" => {
            let ids: Vec<String> = args.iter().map(|id| id.as_str().unwrap_or_default().to_owned()).collect();
            mine.tools.clear_routine_tool_scopes(&mut ws.write(), &ids);
            Ok(Value::Null)
        }
        method => {
            let call = Call { ws: ws.clone(), method: method.into(), args: Args(args.to_vec()), caller: Caller::local(), cancel: CancellationToken::new() };
            ws.call(call).await.map_err(|error| error.message().to_owned())
        }
    }
}

fn final_state(fixture: &Fixture) -> Value {
    let state = fixture.ws.read();
    let key = |name: &str| state.keys().get(name).cloned().unwrap_or(Value::Null);
    let settings = state.settings();
    let servers: Vec<Value> = key("mcpServers")
        .as_array()
        .map(|servers| {
            servers
                .iter()
                .map(|server| json!({"id": server.at("id"), "backgroundSync": server.at("backgroundSync"), "recordTypes": server.at("recordTypes")}))
                .collect()
        })
        .unwrap_or_default();
    let catalog: Vec<Value> = fixture
        .me
        .tools
        .catalog_entries()
        .iter()
        .map(|entry| json!({"name": entry.at("name"), "family": entry.at("family"), "short_description": entry.at("short_description"), "hash": entry.at("hash")}))
        .collect();
    let policies = ["pip", "pip2", "scout"].map(|id| (id.to_owned(), fixture.me.tools.data().bot_policy(id)));
    settle(
        &json!({
            "toolPolicies": key("toolPolicies"),
            "hostToolPolicy": key("hostToolPolicy"),
            "backgroundSync": settings.at("backgroundSync"),
            "sourceRecordTypes": settings.at("sourceRecordTypes"),
            "servers": servers,
            "usage": {"pip": fixture.me.tools.tool_usage("pip"), "pip2": fixture.me.tools.tool_usage("pip2")},
            "catalog": catalog,
            "botPolicies": Value::Object(policies.into_iter().collect()),
        }),
        "",
    )
}

/// The catalog the JavaScript lists is ordered by name in the database; so is this one.
fn by_name(mut value: Value) -> Value {
    if let Some(items) = value.at("catalog").as_array().cloned() {
        let mut items = items;
        items.sort_by(|a, b| js::string(a.at("name")).encode_utf16().cmp(js::string(b.at("name")).encode_utf16()));
        value["catalog"] = Value::Array(items);
    }
    value
}

#[tokio::test(flavor = "multi_thread")]
async fn the_calls_answer_as_the_javascript_workspace_did() {
    let path = format!("{}/tests/golden/workspace.json", env!("CARGO_MANIFEST_DIR"));
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON");
    let fixture = Fixture::new(golden.at("setup"));
    let steps = golden.at("steps").as_array().expect("steps");
    let answers = golden.at("answers").as_array().expect("answers");
    let mut wrong = Vec::new();
    for (index, (call, expected)) in steps.iter().zip(answers).enumerate() {
        let call = call.as_array().expect("a call");
        let name = call[0].as_str().expect("a name");
        let got = step(&fixture, name, &call[1..]).await;
        let got = got.map(|value| settle(&value, ""));
        let matches = if let Some(message) = expected.at("err").as_str() {
            got.as_ref().err().is_some_and(|got| got == message)
        } else if let Some(want) = expected.text("digest") {
            got.as_ref().is_ok_and(|got| digest(got) == want)
        } else {
            got.as_ref().is_ok_and(|got| same(got, expected.at("ok")))
        };
        if !matches && wrong.len() < 6 {
            let shown = |value: &Result<Value, String>| match value {
                Ok(value) => js::stringify(value).chars().take(700).collect::<String>(),
                Err(message) => format!("error: {message}"),
            };
            let want: Result<Value, String> = match expected.text("err") {
                Some(message) => Err(message.to_owned()),
                None => Ok(expected.at("ok").clone()),
            };
            wrong.push(format!("step {index} {}:\n  JavaScript {}\n  Rust       {}", js::stringify(&Value::Array(call.clone())), shown(&want), shown(&got)));
        }
    }
    assert!(wrong.is_empty(), "{} of the steps differ:\n{}", wrong.len(), wrong.join("\n"));
    let got = by_name(final_state(&fixture));
    let want = by_name(golden.at("final").clone());
    assert!(same(&got, &want), "the state at the end differs:\nJavaScript {}\nRust       {}", js::stringify(&want), js::stringify(&got));
}

/// The rows of the catalog's state have no order of their own, and a missing column is a null one.
fn without_nulls(value: &Value) -> Value {
    match value {
        Value::Object(fields) => {
            let mut kept: Vec<(&String, &Value)> = fields.iter().filter(|(_, value)| !value.is_null()).collect();
            kept.sort_by(|a, b| a.0.cmp(b.0));
            Value::Object(kept.into_iter().map(|(key, value)| (key.clone(), without_nulls(value))).collect())
        }
        Value::Array(items) => Value::Array(items.iter().map(without_nulls).collect()),
        other => other.clone(),
    }
}

#[test]
fn the_mcp_catalog_keeps_and_forgets_as_the_javascript_one() {
    use bk_tools::mcp_catalog::{Ident, McpCatalog, proxy_name};

    let path = format!("{}/tests/golden/workspace.json", env!("CARGO_MANIFEST_DIR"));
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON");
    let fixture = Fixture::new(golden.at("setup"));
    let store = fixture.ws.store().clone();
    let make = || McpCatalog::new(Some(store.clone()), proxy_name);
    let catalog = make();
    let steps = golden.at("mcp").at("steps").as_array().expect("steps");
    let answers = golden.at("mcp").at("answers").as_array().expect("answers");
    let ident = |value: &Value| -> (String, String, String, String) {
        (js::string(value.at("id")), js::string(value.at("key")), js::string(value.at("name")), js::string(value.at("family")))
    };
    let mut wrong = Vec::new();
    for (index, (step, expected)) in steps.iter().zip(answers).enumerate() {
        let step = step.as_array().expect("a step");
        let name = step[0].as_str().expect("a name");
        let at = step.last().and_then(Value::as_i64).unwrap_or(0);
        match name {
            "reload" => catalog.load(),
            "replace" => {
                let (id, key, server, family) = ident(&step[1]);
                catalog.replace(&Ident { id: &id, key: &key, name: &server, family: &family }, &step[2], at);
            }
            "failed" => {
                let (id, key, ..) = ident(&step[1]);
                catalog.failed(&id, &key, text(&step[2]), text(&step[3]), at, 0.5);
            }
            "ok" => {
                let (id, key, ..) = ident(&step[1]);
                catalog.ok(&id, &key, at);
            }
            "dropTool" => {
                let (id, key, ..) = ident(&step[1]);
                catalog.drop_tool(&id, &key, text(&step[2]));
            }
            "remove" => catalog.remove(text(&step[1])),
            "removePrefix" => catalog.remove_prefix(text(&step[1])),
            other => panic!("nothing runs {other}"),
        }
        let mut ids = catalog.ids();
        let listed = ids.clone();
        ids.push("ghost".into());
        let servers: bk_base::Map = ids
            .iter()
            .map(|id| {
                let tools = catalog.tools_for(id).map_or(Value::Null, Value::Array);
                let state = catalog.state(id).map_or(Value::Null, |state| state.to_json());
                (
                    id.clone(),
                    json!({"tools": tools, "has": catalog.has(id), "state": state, "stale": catalog.stale(id, "k1"), "old": catalog.old(id, at + 90_000_000), "backingOff": catalog.backing_off(id, "k1", at)}),
                )
            })
            .collect();
        let got = without_nulls(&json!({"ids": listed, "servers": Value::Object(servers)}));
        if !same(&got, &without_nulls(expected)) && wrong.len() < 3 {
            wrong.push(format!(
                "step {index} {}:\n  JavaScript {}\n  Rust       {}",
                js::stringify(&Value::Array(step.clone())),
                js::stringify(&without_nulls(expected)),
                js::stringify(&got)
            ));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn full_text_search_ranks_as_the_javascript_one() {
    use bk_tools::search::search_deferred_tools;

    let path = format!("{}/tests/golden/workspace.json", env!("CARGO_MANIFEST_DIR"));
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON");
    let fixture = Fixture::new(golden.at("setup"));
    let tools: Vec<Value> = golden.at("setup").at("tools").as_array().cloned().unwrap_or_default();
    let queries = [
        ("memory", None),
        ("routine schedule", None),
        ("gmail emails", None),
        ("issues linear", Some("mcp:linear")),
        ("mail", None),
        ("send", None),
        ("wiki", None),
        ("pay", None),
        ("mem*", None),
        ("read", None),
        ("memory_read", None),
        ("Memory", None),
        ("a-b", None),
        ("x OR y", None),
        ("NEAR(memory read)", None),
        ("\"quoted\"", None),
        ("the", None),
        ("fetch", Some("composio")),
        ("*", Some("memory")),
        ("", None),
        ("日本語", None),
        ("person", None),
        ("id string", None),
    ];
    let usage = json!({"wiki_read": 3, "memory_write": {"count": 2}});
    let expected = golden.at("fts").as_array().expect("fts");
    assert_eq!(queries.len(), expected.len());
    assert!(fixture.me.tools.data().has_fts(), "the index is there");
    for ((query, family), want) in queries.iter().zip(expected) {
        let family = family.map_or(Value::Null, |family| json!(family));
        let got = Value::Array(search_deferred_tools(Some(fixture.me.tools.data()), &tools, &usage, query, &family, Some(8.0)));
        assert!(same(&got, want), "{query:?}:\nJavaScript {}\nRust       {}", js::stringify(want), js::stringify(&got));
    }
}

#[tokio::test]
async fn a_change_to_what_a_source_may_do_starts_the_sessions_again() {
    let path = format!("{}/tests/golden/workspace.json", env!("CARGO_MANIFEST_DIR"));
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON");
    let fixture = Fixture::new(golden.at("setup"));
    let released = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = released.clone();
    fixture.me.release_with(std::sync::Arc::new(move || {
        count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }));
    let seen = || released.load(std::sync::atomic::Ordering::SeqCst);
    step(&fixture, "setBackgroundSync", &[json!("composio"), json!("github"), json!("deny")]).await.expect("changed");
    step(&fixture, "setSourceRecordTypes", &[json!("mac"), json!("mail"), Value::Null]).await.expect("changed");
    assert_eq!(seen(), 2);
    // A refusal changes nothing.
    step(&fixture, "setBackgroundSync", &[json!("mac"), json!("calendar"), json!("deny")]).await.expect_err("an unknown source");
    assert_eq!(seen(), 2);
}
