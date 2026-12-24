//! Replays tests/golden/*.json: what the JavaScript modules answered (see tests/generate.mjs) against what this crate answers.

use std::collections::HashMap;

use bk_base::{Json, Value};
use bk_tools::{
    background::*,
    families::*,
    mcp_catalog::{ServerState, backoff_ms, proxy_name, proxy_prefix, stored_definition, unavailable_reason},
    scope::*,
    search::*,
    summary::{build_catalog_entry, short_description, summarize_bot_tools},
};

type Answer = Result<Value, String>;

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn opt_text(value: &Value) -> Option<&str> {
    value.as_str()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn texts(value: &Value) -> Vec<String> {
    list(value).iter().map(|item| text(item).to_owned()).collect()
}

fn catalog(value: &Value) -> Option<Catalog> {
    value.as_object().map(|map| map.iter().map(|(name, entry)| (name.clone(), entry.clone())).collect::<HashMap<_, _>>())
}

fn option<T: Into<Value>>(value: Option<T>) -> Answer {
    Ok(value.map_or(Value::Null, Into::into))
}

fn strings(values: Vec<String>) -> Answer {
    Ok(Value::Array(values.into_iter().map(Value::String).collect()))
}

fn failed<T: Into<Value>>(result: Result<Option<T>, bk_base::Error>) -> Answer {
    result.map(|value| value.map_or(Value::Null, Into::into)).map_err(|error| error.message().to_owned())
}

fn state_of(value: &Value) -> Option<ServerState> {
    value.is_object().then(|| ServerState {
        last_error_code: value.text("last_error_code").map(str::to_owned),
        last_error: value.text("last_error").map(str::to_owned),
        last_error_at: value.at("last_error_at").as_i64(),
        ..ServerState::default()
    })
}

fn number_of(value: &Value) -> Option<f64> {
    if value.is_null() { None } else { Some(bk_base::js::to_number(value)) }
}

fn policy_call(name: &str, a: &[Value]) -> Option<Answer> {
    let tool = |i: usize| a[i].is_object().then(|| &a[i]);
    Some(match name {
        "mcp_server_slug" => Ok(mcp_server_slug(text(&a[0])).into()),
        "mcp_server_family_id" => Ok(mcp_server_family_id(text(&a[0])).into()),
        "is_mcp_server_family" => Ok(is_mcp_server_family(text(&a[0])).into()),
        "mcp_server_slug_from_family" => option(mcp_server_slug_from_family(text(&a[0]))),
        "normalize_family_value" => option(normalize_family_value(&a[0])),
        "normalize_setting_value" => option(normalize_setting_value(&a[0])),
        "default_setting_for_tool" => Ok(default_setting_for_tool(text(&a[0]), text(&a[1])).into()),
        "default_setting_for_family" => Ok(default_setting_for_family(text(&a[0])).into()),
        "family_for_tool" => Ok(family_for_tool(opt_text(&a[0]), tool(1), catalog(&a[2]).as_ref()).into()),
        "scope_targets_for_tool" => strings(scope_targets_for_tool(opt_text(&a[0]), tool(1), catalog(&a[2]).as_ref())),
        "is_tool_verified_read_only" => Ok(is_tool_verified_read_only(opt_text(&a[0]), tool(1), catalog(&a[2]).as_ref()).into()),
        "normalize_host_policy" => Ok(normalize_host_policy(&a[0])),
        "resolve_host_family_setting" => Ok(resolve_host_family_setting(&a[0], text(&a[1]))),
        "normalize_bot_policy" => Ok(normalize_bot_policy(&a[0])),
        "resolve_bot_tool_setting" => {
            let family = family_for_tool(Some(text(&a[1])), None, None);
            Ok(resolve_bot_tool_setting(&a[0], text(&a[1]), &family, a[2].is_object().then_some(&a[2])).to_json())
        }
        "resolve_bot_tool_setting_family" => Ok(resolve_bot_tool_setting(&a[0], text(&a[1]), text(&a[2]), a[3].is_object().then_some(&a[3])).to_json()),
        "resolve_mcp_server_setting" => Ok(resolve_mcp_server_setting(&a[0], text(&a[1]), a[2].is_object().then_some(&a[2]))),
        "normalize_scope_level" => option(normalize_scope_level(&a[0])),
        "normalize_scope_target" => option(normalize_scope_target(&a[0])),
        "parent_family_for_scope_target" => option(parent_family_for_scope_target(&a[0])),
        "sanitize_scope_policy_map" => Ok(sanitize_scope_policy_map(&a[0])),
        "raw_mcp_operation_name" => Ok(raw_mcp_operation_name(opt_text(&a[0]), tool(1)).into()),
        "composio_toolkit_from_slug" => Ok(composio_toolkit_from_slug(opt_text(&a[0]), tool(1)).into()),
        "scope_targets_for_mcp_server" => strings(scope_targets_for_mcp_server(opt_text(&a[0]), a[1] == true)),
        "short_description" => Ok(short_description(&a[0], 160).into()),
        "short_description_len" => Ok(short_description(&a[0], a[1].as_u64().unwrap_or(0) as usize).into()),
        "build_catalog_entry" => Ok(build_catalog_entry(&a[0], a[1].as_i64().unwrap_or(0))),
        "summarize_bot_tools" => Ok(summarize_bot_tools(text(&a[0]), text(&a[1]), list(&a[2]), &a[3], &a[4], &a[5], &a[6])),
        _ => return None,
    })
}

fn background_call(name: &str, a: &[Value]) -> Option<Answer> {
    Some(match name {
        "normalize_background_sync" => failed(normalize_background_sync(&a[0])),
        "normalize_toolkit_slug" => Ok(normalize_toolkit_slug(&a[0]).into()),
        "background_sync_field" => background_sync_field(&a[0], &a[1]).map_err(|error| error.message().to_owned()),
        "is_background_turn" => Ok(is_background_turn(&a[0]).into()),
        "is_mcp_server_allowed_in_background" => Ok(is_mcp_server_allowed_in_background(&a[0]).into()),
        "mcp_server_background_sync" => Ok(mcp_server_background_sync(&a[0]).into()),
        "is_composio_endpoint" => Ok(is_composio_endpoint(&a[0]).into()),
        "is_mac_source_allowed" => Ok(is_mac_source_allowed_in_background(&a[0], text(&a[1])).into()),
        "mac_source_background_sync" => Ok(mac_source_background_sync(&a[0], text(&a[1])).into()),
        "find_composio_server" => Ok(find_composio_server(list(&a[0])).cloned().unwrap_or(Value::Null)),
        "is_composio_server" => Ok(is_composio_server(&a[0], list(&a[1])).into()),
        "denied_composio_toolkits" => strings(denied_composio_toolkits(&a[0])),
        "composio_toolkit_background_sync" => Ok(composio_toolkit_background_sync(&a[0], &a[1]).into()),
        "is_composio_toolkit_allowed" => Ok(is_composio_toolkit_allowed_in_background(list(&a[0]), &a[1], &a[2]).into()),
        "match_denied_composio_slug" => Ok(match_denied_composio_slug(text(&a[0]), &texts(&a[1])).into()),
        "composio_tool_blocked_in_background" => Ok(composio_tool_blocked_in_background(&a[0], text(&a[1])).into()),
        "composio_meta_tool_denied_slugs" => strings(composio_meta_tool_denied_slugs(&a[0], text(&a[1]), &a[2])),
        "filter_composio_search_result" => Ok(filter_composio_search_result(&a[0], &a[1])),
        "normalize_record_types" => {
            failed(normalize_record_types(&a[0]).map(|types| types.map(|types| Value::Array(types.into_iter().map(Value::String).collect()))))
        }
        "source_record_types_field" => source_record_types_field(&a[0], &a[1]).map_err(|error| error.message().to_owned()),
        _ => return None,
    })
}

fn search_call(name: &str, a: &[Value], fixtures: &Value) -> Option<Answer> {
    let hits = |hits: Vec<Hit>| Ok(Value::Array(hits.iter().map(|hit| hit.to_json(true)).collect()));
    Some(match name {
        "tokenize" => strings(tokenize(text(&a[0]))),
        "bm25_search" => hits(bm25_search(list(fixtures.at("tools")), text(&a[0]), opt_text(&a[1]), &a[2], number_of(&a[3]))),
        "search_deferred_tools_memory" => {
            Ok(Value::Array(search_deferred_tools(None, list(fixtures.at("tools")), &a[2], text(&a[0]), &a[1], number_of(&a[3]))))
        }
        "short_tool_description" => Ok(short_tool_description(&a[0]).into()),
        "full_tool_definition" => Ok(full_tool_definition(&a[0])),
        "is_mcp_tool" => Ok(is_mcp_tool(&a[0]).into()),
        "mcp_unavailable" => Ok(Value::Array(mcp_unavailable(&a[0], &a[1], list(&a[2])))),
        "tool_loading_for" => Ok(tool_loading_for(&a[0], text(&a[1])).into()),
        "tool_loading_field" => Ok(tool_loading_field(&a[0]).into()),
        "resolve_deferral_mode" => Ok(resolve_deferral_mode(text(&a[0]), &a[1], a[2] == true).into()),
        "format_deferred_prompt_line" => Ok(format_deferred_prompt_line(list(&a[0]), &texts(&a[1])).into()),
        "recent_tools_for_run" => {
            let found = recent_tools_for_run(list(fixtures.at("runs")), opt_text(&a[0]), &a[1], number_of(&a[2]), &|_| Vec::new());
            strings(found.into_iter().collect())
        }
        _ => return None,
    })
}

fn mcp_call(name: &str, a: &[Value]) -> Option<Answer> {
    Some(match name {
        "backoff_ms" => Ok(backoff_ms(a[0].as_i64().unwrap_or(0), a[1].as_f64().unwrap_or(0.0)).into()),
        "unavailable_reason" => {
            let tools = a[0].as_array().map(Vec::as_slice);
            Ok(unavailable_reason(tools, state_of(&a[1]).as_ref(), a[2] == true, a[3] == true).into())
        }
        "stored_definition" => Ok(stored_definition(&a[0])),
        "proxy_prefix" => Ok(proxy_prefix(text(&a[0])).into()),
        "proxy_name" => Ok(proxy_name(text(&a[0]), text(&a[1])).into()),
        _ => return None,
    })
}

/// Numbers compare by value, as JSON in JavaScript has only one kind, and a search score within a
/// few units of the last place: V8's `Math.log` and the system's `ln` are not always the same bit.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => match (a.as_f64(), b.as_f64()) {
            (Some(a), Some(b)) => a == b || (a - b).abs() <= 1e-12 * a.abs().max(b.abs()),
            _ => false,
        },
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().zip(b.iter()).all(|((ka, a), (kb, b))| ka == kb && same(a, b)),
        _ => a == b,
    }
}

/// The cases with a time of day only match where the local zone is UTC, which is where the file was made.
fn needs_utc(file: &str, args: &[Value]) -> bool {
    file == "mcp" && args.get(1).is_some_and(|state| state.at("last_error_at").as_i64().is_some_and(|at| at != 0)) && args.len() == 4
}

fn replay(file: &str, call: impl Fn(&str, &[Value], &Value) -> Option<Answer>) -> usize {
    let path = format!("{}/tests/golden/{file}.json", env!("CARGO_MANIFEST_DIR"));
    let all: Value = serde_json::from_str(&std::fs::read_to_string(&path).expect("the golden file is there")).expect("the golden file is JSON");
    let utc = bk_base::time::in_zone(0, None);
    let utc = utc.hour() == 0 && utc.minute() == 0;
    let mut count = 0;
    let mut wrong = Vec::new();
    for (name, cases) in all.as_object().expect("an object") {
        let Some(cases) = cases.as_array().filter(|cases| cases.first().is_some_and(Value::is_array)) else { continue };
        for case in cases {
            let args = list(&case[0]);
            if !utc && needs_utc(file, args) {
                continue;
            }
            let expected: Answer = match case[1].at("err").as_str() {
                Some(message) => Err(message.to_owned()),
                None => Ok(case[1].at("ok").clone()),
            };
            let Some(got) = call(name, args, &all) else { panic!("{file}: nothing replays {name}") };
            count += 1;
            let matches = match (&expected, &got) {
                (Ok(a), Ok(b)) => same(a, b),
                (Err(a), Err(b)) => a == b,
                _ => false,
            };
            if !matches && wrong.len() < 12 {
                wrong.push(format!("{name}({}): JavaScript {expected:?}, Rust {got:?}", serde_json::to_string(&case[0]).unwrap_or_default()));
            }
        }
    }
    assert!(wrong.is_empty(), "{file}: {} of the cases differ, the first:\n{}", wrong.len(), wrong.join("\n"));
    count
}

#[test]
fn policy_matches_the_javascript() {
    let count = replay("policy", |name, args, _| policy_call(name, args));
    assert!(count > 1700, "{count}");
}

#[test]
fn background_sync_matches_the_javascript() {
    let count = replay("background", |name, args, _| background_call(name, args));
    assert!(count > 700, "{count}");
}

#[test]
fn search_matches_the_javascript() {
    let count = replay("search", search_call);
    assert!(count > 400, "{count}");
}

#[test]
fn the_mcp_catalog_helpers_match_the_javascript() {
    let count = replay("mcp", |name, args, _| mcp_call(name, args));
    assert!(count > 70, "{count}");
}
