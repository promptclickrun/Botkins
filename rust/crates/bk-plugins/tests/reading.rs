//! `plugin-reading.mjs` and `shown-text.mjs`, against what Node answers (tests/generate.mjs).

mod common;

use bk_base::{Json, Value, js, json};
use bk_plugins::reading::{self, describe_starts, plugin_starts};
use bk_plugins::shown;
use common::{cases, files_of, golden, same};

fn trimmed(mut value: Value, summary: bool) -> Value {
    if let Some(pad) = value.pointer_mut("/manifest/pad") {
        *pad = Value::from(format!("length {}", pad.as_str().map_or(0, js::len)));
    }
    if summary {
        value["manifest"] = {
            let mut manifest = value["manifest"].clone();
            manifest["hooks"] = Value::from("many");
            manifest
        };
        let rows = value["notRun"].as_array().cloned().unwrap_or_default();
        let kept: Vec<Value> = rows.iter().take(2).chain(rows.iter().skip(rows.len().saturating_sub(2))).cloned().collect();
        value["notRun"] = Value::Array(kept);
        value["count"] = Value::from(rows.len());
    }
    value
}

#[test]
fn what_a_plugin_starts_is_what_node_reads() {
    let golden = golden("reading");
    for case in cases(&golden, "fixtures") {
        let name = case.text("name").unwrap();
        let files = files_of(case.at("files"));
        let summary = case.yes("summary");
        let read = reading::files_reader(&files);
        let starts = plugin_starts(&read);
        same(&format!("{name}: starts"), &trimmed(starts.to_value(), summary), case.at("starts"));
        let described = describe_starts(&starts);
        let mut shown = described.to_value();
        if summary {
            shown["notRun"]["items"] = Value::Array(shown["notRun"]["items"].as_array().unwrap().iter().take(2).cloned().collect());
        }
        same(&format!("{name}: description"), &shown, case.at("described"));
        let not_run = described.not_run.clone().unwrap_or_else(|| json!([]));
        let others = ["Other warning.".to_owned()];
        let warnings = reading::start_warnings(&described.mcp_servers, &described.hooks, &others, &not_run);
        same(&format!("{name}: warnings"), &json!(warnings), case.at("warnings"));
        same(&format!("{name}: language servers"), &json!(reading::lsp_names(&read)), case.at("lsp"));
        same(
            &format!("{name}: what runs"),
            &Value::Array(reading::plugin_runs(&json!({ "hooks": described.hooks, "mcpServers": described.mcp_servers }))),
            case.at("runs"),
        );
    }
}

#[test]
fn names_a_plugin_may_set() {
    let golden = golden("reading");
    for case in cases(&golden, "names") {
        let name = case.text("name").unwrap();
        let given = case.at("value");
        let value = if given.has("absent") { None } else { Some(given.at("value")) };
        let why = reading::why_not_set(name, value);
        assert_eq!(why.as_deref(), case.text("why"), "{name:?} {given}");
        if value.is_none() {
            assert_eq!(reading::env_name(name), case.yes("plain"), "{name:?}");
        }
    }
}

#[test]
fn paths_and_files_of_a_plugin() {
    let golden = golden("reading");
    for case in cases(&golden, "paths") {
        let path = case.text("path").unwrap();
        assert_eq!(reading::declared_path(path).as_deref(), case.text("declared"), "{path:?}");
    }
    for case in cases(&golden, "config") {
        let path = case.text("path").unwrap();
        assert_eq!(reading::config_file(path), case.yes("config"), "{path:?}");
        assert_eq!(reading::dependency_folder(path).as_deref(), case.text("folder"), "{path:?}");
    }
    for case in cases(&golden, "handed") {
        let path = case.text("path").unwrap();
        let bytes = js::to_number(case.at("bytes"));
        assert_eq!(reading::handed_on(path, bytes), case.yes("handed"), "{path:?} {bytes}");
    }
}

#[test]
fn the_lists_are_node_lists() {
    let golden = golden("reading");
    let constants = golden.at("constants");
    let events: Vec<(String, String)> =
        constants.at("events").as_object().unwrap().iter().map(|(key, value)| (key.clone(), value.as_str().unwrap().to_owned())).collect();
    let mine: Vec<(String, String)> = reading::EVENTS.iter().map(|(a, b)| ((*a).to_owned(), (*b).to_owned())).collect();
    assert_eq!(mine, events);
    assert_eq!(json!(reading::BUILT_IN_VALUES), *constants.at("builtIn"));
    assert_eq!(json!(reading::MANIFESTS), *constants.at("manifests"));
    let reserved: Vec<&str> = constants.texts("reserved");
    assert_eq!(reading::RESERVED.to_vec(), reserved);
    same("names not set", &reading::names_not_set(), constants.at("notSet"));
    assert_eq!(reading::STARTS, constants.whole("starts").unwrap());
    let limits = constants.at("limits");
    assert_eq!(reading::limits::HOOK_COMMAND as i64, limits.whole("hookCommand").unwrap());
    assert_eq!(reading::limits::FILE as i64, limits.whole("file").unwrap());
    assert_eq!(reading::limits::URL as i64, limits.whole("url").unwrap());
    assert_eq!(reading::PLAN_NOT_RUN_ROWS as i64, constants.list("rows")[0].as_i64().unwrap());
}

#[test]
fn warnings_are_made_again_from_the_lists() {
    let golden = golden("reading");
    for case in cases(&golden, "warnings") {
        let mcp = case.list("mcp");
        let hooks = case.list("hooks");
        let others: Vec<String> = case.texts("others").into_iter().map(str::to_owned).collect();
        let out = reading::start_warnings(mcp, hooks, &others, case.at("notRun"));
        same("warnings", &json!(out), case.at("out"));
    }
}

#[test]
fn text_for_a_decision_has_no_hidden_characters() {
    let golden = golden("reading");
    for case in cases(&golden, "shown") {
        let text = case.text("text").unwrap();
        assert_eq!(shown::shown_text(text), case.text("shown").unwrap(), "{text:?}");
        assert_eq!(shown::has_unshown(text), case.yes("has"), "{text:?}");
        assert_eq!(shown::plain_text(text), case.text("plain").unwrap(), "{text:?}");
        assert_eq!(shown::has_unplain(text), case.yes("hasPlain"), "{text:?}");
    }
}
