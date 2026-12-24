//! Replays what the JavaScript made of fixed inputs (`tests/generate.mjs` writes `tests/golden/*.json`).

use std::path::PathBuf;

use bk_next::{caps, config, plan, wording};
use serde_json::{Value, json};

fn cases(name: &str) -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).expect("a list of cases")
}

fn text(value: &Value, name: &str) -> String {
    value[name].as_str().unwrap_or_default().to_owned()
}

#[test]
fn a_read_is_cut_as_the_javascript_cut_it() {
    let all = cases("cap-read");
    for case in &all {
        assert_eq!(caps::cap_read(&text(case, "text"), &case["input"]), text(case, "want"), "input {}", case["input"]);
    }
    assert!(all.len() >= 10);
}

#[test]
fn a_commands_output_is_cut_as_the_javascript_cut_it() {
    let all = cases("cap-shell");
    for case in &all {
        let got = caps::cap_shell(&text(case, "text"));
        let want = text(case, "want");
        assert_eq!(got.len(), want.len(), "lengths differ for a text of {} bytes", text(case, "text").len());
        assert!(got == want, "output differs for a text of {} bytes", text(case, "text").len());
    }
    assert!(all.len() >= 8);
}

#[test]
fn the_engines_compaction_follows_the_models_window() {
    let all = cases("compaction");
    for case in &all {
        let input = &case["input"];
        if let Some(window) = case["window"].as_f64().filter(|_| !case["settings"].is_null()) {
            let number = |key: &str| input.get(key).and_then(Value::as_f64);
            let default_keep = || 20.0;
            let want = case["settings"]["keepRecentTokens"].as_u64().expect("tokens");
            let trigger = number("triggerPercent").unwrap_or(50.0);
            let keep = number("keepPercent").unwrap_or_else(default_keep);
            assert_eq!(config::keep_recent_tokens(window, trigger, keep), want, "window {window}, input {input}");
        }
        // What is kept is each chat's own to write (`kept.rs`): the engine is told the least.
        let mut engine = case["engine"].clone();
        engine["keep"] = json!({"tokens": 0});
        assert_eq!(config::engine_compaction(&case["input"]), engine, "input {input}");
    }
    assert!(all.len() > 40);
}

#[test]
fn a_plan_is_checked_and_turned_into_todos_as_the_javascript_did() {
    let all = cases("plan");
    for case in &all {
        let checked = plan::checked_plan(&case["input"]);
        match (&checked, case["checked"].get("error").and_then(Value::as_str)) {
            (Err(got), Some(want)) => assert_eq!(got, want, "input {}", case["input"]),
            (Ok(rows), None) => {
                assert_eq!(&Value::Array(rows.clone()), &case["checked"]["ok"], "input {}", case["input"]);
                let rows = Value::Array(rows.clone());
                assert_eq!(plan::to_todo_result(&rows).unwrap_or(Value::Null), case["todos"], "input {}", case["input"]);
                assert_eq!(plan::plan_signature(&rows), text(case, "signature"));
            }
            (got, want) => panic!("input {}: got {got:?}, the JavaScript said {want:?}", case["input"]),
        }
    }
    for case in cases("todos") {
        assert_eq!(plan::to_todo_result(&case["input"]).unwrap_or(Value::Null), case["want"], "input {}", case["input"]);
        assert_eq!(plan::plan_signature(&case["input"]), text(&case, "signature"));
    }
}

#[test]
fn the_engine_is_named_the_botkins_way() {
    for case in cases("wording") {
        assert_eq!(wording::botkins_wording(&text(&case, "input")), text(&case, "want"), "input {}", case["input"]);
    }
}

#[test]
fn the_slash_menu_is_built_as_the_javascript_built_it() {
    use bk_next::inventory::{ServerView, build_inventory};
    let all = cases("inventory");
    for case in &all {
        let input = &case["input"];
        let tools: Vec<bk_proto::session::ToolCard> = serde_json::from_value(input["tools"].clone()).expect("tools");
        let servers: Vec<ServerView> = input["servers"]
            .as_array()
            .expect("servers")
            .iter()
            .map(|server| ServerView {
                name: text(server, "name"),
                status: text(server, "status"),
                tools: server["tools"].as_array().cloned().unwrap_or_default(),
            })
            .collect();
        let native = input["native"].as_array().cloned().unwrap_or_default();
        let got = build_inventory(&text(input, "name"), &tools, &servers, &native, input["compact"].as_bool().unwrap_or(false));
        assert_eq!(got, case["want"], "input {input}");
    }
    assert_eq!(all.len(), 6);
}

/// A folder of skills as the engine's session reads it: names, descriptions, hints and the subcommands of each header.
#[test]
fn skills_are_read_with_their_subcommands_as_the_javascript_read_them() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/skills.json");
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the golden")).expect("json");
    let folder = tempfile::tempdir().expect("a folder");
    for (index, source) in golden["sources"].as_array().expect("sources").iter().enumerate() {
        let skill = folder.path().join(format!("s{index:02}"));
        std::fs::create_dir_all(&skill).expect("a folder");
        std::fs::write(skill.join("SKILL.md"), source.as_str().expect("text")).expect("a file");
    }
    let spec: bk_proto::session::Spec =
        serde_json::from_value(serde_json::json!({"sessionId": "s", "skills": {"directories": [folder.path()]}})).expect("a spec");
    let list = bk_next::skills::enabled_skills(&spec);
    let got: Vec<Value> = list
        .iter()
        .map(|skill| {
            let mut entry = serde_json::json!({"name": skill.name, "description": skill.description});
            if let Some(hint) = &skill.hint {
                entry["hint"] = hint.clone().into();
            }
            if !skill.options.is_empty() {
                entry["options"] = Value::Array(skill.options.clone());
            }
            entry
        })
        .collect();
    let want = golden["want"].as_array().expect("a list");
    assert_eq!(got.len(), want.len(), "{got:#?}");
    for (got, want) in got.iter().zip(want) {
        assert_eq!(got, want);
    }
    assert_eq!(Value::Array(bk_next::skills::choices(&list)), golden["choices"]);
    assert!(want.iter().filter(|skill| skill.get("options").is_some()).count() >= 8);
}

/// Which servers go through the relay, the config the engine gets, and which projections keep an address.
#[tokio::test]
async fn the_relay_projects_servers_as_the_javascript_did() {
    use std::sync::Arc;

    use bk_next::mcp_relay::{ProjectAuth, ProjectGrant, Relay, needs_direct_mcp_proxy};

    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/relay-project.json");
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the golden")).expect("json");
    for case in golden["needs"].as_array().expect("cases") {
        assert_eq!(needs_direct_mcp_proxy(&case["config"]), case["want"].as_bool().expect("a flag"), "config {}", case["config"]);
    }
    let local = regex::Regex::new(r"^http://127\.0\.0\.1:\d+(/mcp/[0-9a-f]{64})$").expect("a pattern");
    for case in golden["sequences"].as_array().expect("sequences") {
        let relay = Relay::listen().await.expect("a relay");
        let mut paths: Vec<String> = Vec::new();
        for (servers, want) in case["sequence"].as_array().expect("steps").iter().zip(case["steps"].as_array().expect("steps")) {
            let list: Vec<(String, Value)> =
                servers.as_array().expect("servers").iter().map(|pair| (pair[0].as_str().expect("a name").to_owned(), pair[1].clone())).collect();
            let auth: ProjectAuth = Arc::new(|_| Box::pin(async { None }));
            let grant: ProjectGrant = Arc::new(|_, _, _| None);
            let out = relay.project(&list, auth, grant).expect("a projection");
            let got: serde_json::Map<String, Value> = out
                .into_iter()
                .map(|(name, mut config)| {
                    let found = config["url"].as_str().and_then(|url| local.captures(url)).map(|found| found[1].to_owned());
                    if let Some(found) = found {
                        let at = paths.iter().position(|seen| *seen == found).unwrap_or_else(|| {
                            paths.push(found);
                            paths.len() - 1
                        });
                        config["url"] = Value::String(format!("<route {at}>"));
                    }
                    (name, config)
                })
                .collect();
            assert_eq!(&Value::Object(got), want, "servers {servers}");
        }
        relay.close();
    }
}

/// An extension's HTML is read as parse5 reads it, and projected onto the form as the JavaScript projected it.
#[test]
fn an_extensions_form_is_read_and_projected_as_the_javascript_did() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/dialog-form.json");
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the golden")).expect("json");
    let (mut trees, mut wrong_trees, mut forms, mut wrong_forms) = (0, Vec::new(), 0, Vec::new());
    for case in golden["cases"].as_array().expect("cases") {
        let html = case["html"].as_str().expect("html");
        if !case["tree"].is_null() {
            trees += 1;
            let got = bk_next::dialog_form::tree_of(html);
            if got != case["tree"] {
                wrong_trees.push(format!("{html:?}\n  want {}\n  got  {got}", case["tree"]));
            }
        }
        forms += 1;
        let got = bk_next::dialog_form::dialog_form(&Value::String(html.to_owned())).unwrap_or(Value::Null);
        if got != case["want"] {
            wrong_forms.push(format!("{html:?}\n  want {}\n  got  {got}", case["want"]));
        }
    }
    let report = |what: &str, wrong: &[String], total: usize| {
        if !wrong.is_empty() {
            panic!("{} of {total} {what} differ:\n{}", wrong.len(), wrong.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
        }
    };
    report("trees", &wrong_trees, trees);
    report("forms", &wrong_forms, forms);
    let schemas = golden["schemas"].as_array().expect("schemas");
    for case in golden["data"].as_array().expect("data") {
        let schema = &schemas[case["schema"].as_u64().expect("an index") as usize];
        let got = bk_next::dialog_form::form_data(schema, &case["content"]).unwrap_or(Value::Null);
        assert_eq!(got, case["want"], "schema {schema}, content {}", case["content"]);
    }
    assert!(trees > 600 && forms > 700);
}
