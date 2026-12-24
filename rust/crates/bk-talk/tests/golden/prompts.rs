//! The golden cases of tool-schema-size.mjs and the pure parts of session-prompts.mjs.

use std::collections::HashSet;

use bk_base::{Json, Value};
use bk_talk::{session_prompts as sp, tool_schema_size as ts};
use serde_json::json;

use crate::common::*;

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn strings(value: &Value) -> Vec<String> {
    list(value).iter().map(|item| item.as_str().unwrap_or_default().to_owned()).collect()
}

fn count(value: &Value, key: &str) -> usize {
    value.at(key).as_u64().unwrap_or(0) as usize
}

fn estimate(value: &Value) -> Option<ts::ContextBreakdown> {
    value.is_object().then(|| ts::ContextBreakdown {
        system: count(value, "system"),
        tools: count(value, "tools"),
        subagents: count(value, "subagents"),
        subagent_prompt: count(value, "subagentPrompt"),
        subagent_tools: count(value, "subagentTools"),
        subagent_custom: count(value, "subagentCustom"),
        tool_count: value.at("toolCount").as_u64().map(|n| n as usize),
        subagent_count: value.at("subagentCount").as_u64().map(|n| n as usize),
        messages_length: value.at("messagesLength").as_u64().map(|n| n as usize),
    })
}

fn breakdown(found: Option<ts::ContextBreakdown>) -> Out {
    ok(found.map_or(Value::Null, |found| found.to_json()))
}

#[test]
fn prompts() {
    replay("prompts", |f, a| match f {
        "chars_per_token" => ok(ts::SCHEMA_CHARS_PER_TOKEN),
        "tool_name_of" => ok(ts::tool_name_of(&a[0])),
        "is_subagent_tool_name" => ok(a[0].as_str().is_some_and(ts::is_subagent_tool_name)),
        "request_tool_schema" => ok(ts::request_tool_schema(&a[0]).map_or(Value::Null, |found| found.to_json())),
        "payload_tools" => ok(ts::payload_tools(&a[0]).map_or(Value::Null, Value::Array)),
        "tool_schema_field" => ok(ts::tool_schema_field(&a[0]).map_or(Value::Null, |found| found.to_json())),
        "payload_system_text" => ok(ts::payload_system_text(&a[0])),
        "payload_message_count" => maybe(ts::payload_message_count(&a[0])),
        "split_subagents_prompt_section" => {
            let found = ts::split_subagents_prompt_section(a[0].as_str().unwrap_or_default());
            ok(
                json!({ "subagentSection": found.subagent_section, "systemWithoutSubagents": found.system_without_subagents, "hasSubagentsSection": found.has_subagents_section }),
            )
        }
        "payload_custom_agents" => {
            let found = ts::payload_custom_agents(&a[0]);
            ok(json!({ "count": found.count, "chars": found.chars }))
        }
        "request_context_breakdown" => {
            let extra = &a[1];
            let given = |key: &str| extra.get(key).cloned();
            breakdown(ts::request_context_breakdown(
                &a[0],
                &ts::BreakdownExtra {
                    tools: extra.at("tools").as_array().cloned(),
                    loaded_tools: extra
                        .at("loadedTools")
                        .as_array()
                        .map(|names| names.iter().filter_map(|name| name.as_str().map(str::to_owned)).collect::<HashSet<_>>()),
                    system_text: extra.text("systemText").map(str::to_owned),
                    custom_agents: given("customAgents"),
                    subagent_count: given("subagentCount"),
                    messages_length: given("messagesLength"),
                },
            ))
        }
        "spec_context_breakdown" => breakdown(ts::spec_context_breakdown(&a[0])),
        "resolve_context_breakdown" => {
            let data = &a[0];
            let number = |key: &str| data.at(key).as_f64();
            ok(ts::resolve_context_breakdown(ts::Overhead {
                current_tokens: number("currentTokens").unwrap_or(0.0),
                system: number("system").unwrap_or(0.0),
                tools: number("tools").unwrap_or(0.0),
                subagents: number("subagents").unwrap_or(0.0),
                tool_count: number("toolCount"),
                subagent_count: number("subagentCount"),
                messages_length: number("messagesLength"),
            })
            .to_json())
        }
        "enrich_usage_breakdown" => ok(ts::enrich_usage_breakdown(&a[0], estimate(&a[1]).as_ref())),
        "constants" => ok(json!({
            "LIVE_PARTS": Value::Object(sp::LIVE_PARTS.iter().map(|(key, label)| ((*key).to_owned(), Value::from(*label))).collect()),
            "NOTE_HEAD": sp::NOTE_HEAD,
            "TOOLS_HEAD": sp::TOOLS_HEAD,
            "CONTEXT_NOTE_PART_MAX_BYTES": sp::CONTEXT_NOTE_PART_MAX_BYTES,
        })),
        "line_delta" => {
            let delta = sp::line_delta(&a[0], &a[1]);
            ok(json!({ "added": delta.added, "removed": delta.removed }))
        }
        "context_note" => ok(sp::context_note(&a[0], &a[1])),
        "digest" => ok(sp::digest(&a[0])),
        "tool_changes" => {
            let told = sp::ToolsTold { untold: strings(a[2].at("untold")), missing: strings(a[2].at("missing")) };
            let loading = sp::ToolsLoading { on_demand: strings(a[3].at("onDemand")), seen: a[3].at("seen").as_array().map(|_| strings(a[3].at("seen"))) };
            let found = sp::tool_changes(&strings(&a[0]), &strings(&a[1]), &told, &loading);
            ok(json!({ "note": found.note, "added": found.added, "missing": found.missing, "later": found.later }))
        }
        "stable_tools" => {
            let mut known: Vec<Value> = list(&a[0]).to_vec();
            let found = sp::stable_tools(&mut known, list(&a[1]));
            let slots: Vec<Value> = found
                .tools
                .iter()
                .map(|slot| match slot {
                    sp::Slot::Current(at) => json!({ "live": at }),
                    sp::Slot::Missing(tool) => json!({ "missing": tool }),
                })
                .collect();
            ok(json!({ "slots": slots, "changed": found.changed, "known": known }))
        }
        other => panic!("unknown case {other}"),
    });
}
