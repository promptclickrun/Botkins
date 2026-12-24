//! Replays the golden vectors of micro-compaction (`providers/botkins/micro-compaction.mjs`).
mod common;

use bk_gateway::micro_compaction::{Block, MicroCompactOptions, Projected, Role, estimate_tokens, options_for_window, plan};
use common::{digest, expand, golden, golden_one, recorded, same};
use serde_json::{Value, json};

fn blocks(content: &Value) -> Vec<Block> {
    match content {
        Value::String(text) => vec![Block::Text(text.clone())],
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| match part["type"].as_str() {
                Some("text") => part["text"].as_str().map(|text| Block::Text(text.to_owned())),
                Some("image") => Some(Block::Image),
                Some("thinking") => part["thinking"].as_str().map(|text| Block::Thinking(text.to_owned())),
                Some("toolCall") => Some(Block::ToolCall {
                    id: part["id"].as_str().unwrap_or_default().to_owned(),
                    name: part["name"].as_str().unwrap_or_default().to_owned(),
                    arguments: if part["arguments"].is_null() { json!({}) } else { part["arguments"].clone() },
                }),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// The conversation as the planner reads it: one projected message for each message of each entry.
fn projected(entries: &Value) -> Vec<Projected> {
    let mut out = Vec::new();
    for entry in entries.as_array().into_iter().flatten() {
        for message in entry["messages"].as_array().into_iter().flatten() {
            if !message.is_object() {
                continue;
            }
            let role = match message["role"].as_str() {
                Some("assistant") => Role::Assistant,
                Some("toolResult") => Role::ToolResult,
                _ => Role::User,
            };
            out.push(Projected {
                role,
                content: blocks(&message["content"]),
                tool_call_id: message["toolCallId"].as_str().unwrap_or_default().to_owned(),
                tool_name: message["toolName"].as_str().map(str::to_owned),
                entry_id: entry["sourceEntry"]["id"].as_str().unwrap_or_default().to_owned(),
                is_message: entry["sourceEntry"]["type"] == "message",
            });
        }
    }
    out
}

fn options(over: &Value) -> MicroCompactOptions {
    let mut each = MicroCompactOptions::default();
    let number = |key: &str| over.get(key).and_then(Value::as_f64);
    if let Some(value) = number("triggerTokens") {
        each.trigger_tokens = value;
    }
    if let Some(value) = number("targetTokens") {
        each.target_tokens = value;
    }
    if let Some(value) = number("minSavingsTokens") {
        each.min_savings_tokens = value;
    }
    if let Some(value) = number("keepRecentToolResults") {
        each.keep_recent_tool_results = value.max(0.0) as usize;
    }
    if let Some(value) = number("minPruneChars") {
        each.min_prune_chars = value as usize;
    }
    if let Some(value) = number("minDuplicateReadChars") {
        each.min_duplicate_read_chars = value as usize;
    }
    each
}

/// The conversation the generator's `make` builds: tool calls of every kind, each answered by a result of its own size.
fn make(calls: &Value, recipe: &Value) -> Value {
    let mut entries = vec![json!({"sourceEntry": {"id": "u", "type": "other"}, "messages": [{"role": "user", "content": "go"}]})];
    let count = recipe["count"].as_u64().unwrap_or(0) as usize;
    for call in calls.as_array().into_iter().flatten().take(count) {
        let (id, name, args, size) = (call[0].as_str().unwrap_or(""), &call[1], &call[2], call[3].as_u64().unwrap_or(0));
        entries.push(json!({"sourceEntry": {"id": "a", "type": "other"}, "messages": [{"role": "assistant", "content": [{"type": "text", "text": "ok"}, {"type": "toolCall", "id": id, "name": name, "arguments": args}]}]}));
        let content = match recipe["texts"].get(id).filter(|text| !text.is_null()) {
            Some(text) => text.clone(),
            None => {
                let size = recipe["sizes"].get(id).and_then(Value::as_u64).unwrap_or(size);
                json!([{"type": "text", "text": {"$rep": ["abcdefghij", size]}}])
            }
        };
        entries.push(json!({"sourceEntry": {"id": format!("e-{id}"), "type": "message"}, "messages": [{"role": "toolResult", "toolCallId": id, "toolName": name, "content": content}]}));
    }
    Value::Array(entries)
}

#[test]
fn planning() {
    let file = golden_one("compaction-plan");
    for case in file["cases"].as_array().expect("cases") {
        let input = &case["i"];
        let entries = expand(&if input.get("recipe").is_some() {
            make(&file["calls"], &input["recipe"])
        } else {
            file["bases"][input["base"].as_str().unwrap_or("")].clone()
        });
        let turns = input["turnsSinceLastSweep"].as_f64().unwrap_or(f64::INFINITY);
        let done = plan(
            &projected(&entries),
            input["lastUsageTokens"].as_f64().unwrap_or(0.0),
            input["idleMs"].as_f64().unwrap_or(0.0),
            input["cacheRetention"] == "long",
            turns,
            &options(&input["options"]),
        );
        let drafts: Vec<Value> = done
            .drafts
            .iter()
            .map(|draft| json!({"type": "context_edit", "targetId": draft.target_id, "replacement": {"content": [{"type": "text", "text": draft.stub}]}}))
            .collect();
        let got = json!({"ok": {"drafts": drafts, "reclaimedTokens": done.reclaimed_tokens, "reason": done.reason}});
        same(&input["name"], &digest(&got), &case["o"]);
    }
}

#[test]
fn estimating() {
    for case in golden("compaction-estimate") {
        let entries = expand(&case["i"]);
        let got = json!({"ok": estimate_tokens(&projected(&entries))});
        same(&case, &got, &case["o"]);
    }
}

#[test]
fn window_options() {
    for case in golden("compaction-options") {
        let window = case["i"]["window"].clone();
        let window = if window.is_object() { Value::Null } else { window };
        let got = match options_for_window(&recorded(&window), &case["i"]["compaction"]) {
            Some(each) => {
                json!({"ok": {"triggerTokens": each.trigger_tokens, "targetTokens": each.target_tokens, "minSavingsTokens": each.min_savings_tokens}})
            }
            None => json!({"ok": {}}),
        };
        same(&case, &got, &case["o"]);
    }
}
