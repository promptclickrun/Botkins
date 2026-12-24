//! The golden cases of link/activityModel.mjs: step kinds, inputs, headlines, groups and the feed.

use bk_base::{Value, js};
use bk_state::{Doc, Step};
use bk_talk::activity_model as m;
use serde_json::json;

use crate::common::*;

fn step_of(value: &Value) -> Step {
    Doc::from_map(value.as_object().cloned().unwrap_or_default())
}

/// The steps of a JSON list; a null in the list is no step.
fn steps_of(value: &Value) -> Vec<Step> {
    value.as_array().into_iter().flatten().filter(|step| !step.is_null()).map(step_of).collect()
}

fn ids(steps: &[&Step]) -> Value {
    Value::Array(steps.iter().map(|step| Value::from(step.id.clone())).collect())
}

/// A tool name as the JavaScript reads one: `String(name || "")`.
fn names(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().map(|name| if bk_base::json::truthy(name) { js::string(name) } else { String::new() }).collect()
}

#[test]
fn model() {
    replay("model", |f, a| match f {
        "is_lookup_tool" => ok(m::is_lookup_tool(&text_of(&a[0]))),
        "is_bridge_wrapper_tool" => ok(m::is_bridge_wrapper_tool(&text_of(&a[0]))),
        "tool_kind" => ok(m::tool_kind(&text_of(&a[0])).map_or(Value::Null, Value::from)),
        "is_coding_kind" => ok(m::is_coding_kind(a[0].as_str().unwrap_or_default())),
        "command_shown" => ok(m::command_shown(a[0].as_str().unwrap_or_default())),
        "format_lookup_line" => ok(m::format_lookup_line(a[0].as_i64().unwrap_or(0).max(0) as usize, a[1].as_bool().unwrap_or(false))),
        "format_working_duration" => ok(m::format_working_duration(a[0].as_f64().unwrap_or(0.0))),
        "clip_lines" => {
            let clipped = m::clip_lines(a[0].as_str().unwrap_or_default(), a[1].as_u64().unwrap_or(0) as usize, a[2].as_bool().unwrap_or(false));
            ok(json!({ "text": clipped.text, "totalLines": clipped.total_lines, "clipped": clipped.clipped }))
        }
        "parse_step_input" => ok(m::parse_step_input(&step_of(&a[0])).to_json()),
        "step_headline" => {
            let step = step_of(&a[0]);
            ok(m::step_headline(&step, &m::parse_step_input(&step)))
        }
        "classify_step" => ok(if a[0].is_null() { Value::Null } else { m::classify_step(&step_of(&a[0])).map_or(Value::Null, Value::from) }),
        "is_lookup_step" => ok(!a[0].is_null() && m::is_lookup_step(&step_of(&a[0]))),
        "lookup_steps" => {
            let steps = steps_of(&a[0]);
            ok(ids(&m::lookup_steps(&steps)))
        }
        "visible_steps" => {
            let steps = steps_of(&a[0]);
            ok(ids(&m::visible_steps(&steps)))
        }
        "summarize_steps" => {
            let steps = steps_of(&a[0]);
            ok(m::summarize_steps(&steps, a[1].as_bool().unwrap_or(false)))
        }
        "summarize_tool_names" => {
            let used = names(&a[0]);
            ok(m::summarize_tool_names(used.iter().map(String::as_str)))
        }
        "unique_kinds" => {
            let steps = steps_of(&a[0]);
            let used = names(&a[1]);
            let used: Vec<&str> = used.iter().map(String::as_str).collect();
            ok(Value::Array(m::unique_kinds(&steps, &used, a[2].as_u64().unwrap_or(0) as usize).into_iter().map(Value::from).collect()))
        }
        "group_for_open_mode" => {
            let steps = steps_of(&a[0]);
            ok(Value::Array(
                m::group_for_open_mode(&steps)
                    .iter()
                    .map(|g| json!({ "id": g.id, "primaryKind": g.primary_kind, "steps": ids(&g.steps), "running": g.running, "failedCount": g.failed_count, "label": g.label }))
                    .collect(),
            ))
        }
        "partition_for_fold_mode" => {
            let steps = steps_of(&a[0]);
            ok(Value::Array(
                m::partition_for_fold_mode(&steps)
                    .iter()
                    .map(|block| match block {
                        m::Block::Command { id, step, parsed } => json!({ "kind": "command", "id": id, "step": step.id, "parsed": parsed.to_json() }),
                        m::Block::Diff { id, step, parsed } => json!({ "kind": "diff", "id": id, "step": step.id, "parsed": parsed.to_json() }),
                        m::Block::Group(g) => json!({ "kind": "group", "id": g.id, "steps": ids(&g.steps), "kinds": g.kinds, "label": g.label, "running": g.running, "failedCount": g.failed_count }),
                    })
                    .collect(),
            ))
        }
        "is_step_covered_by_rail" => ok(!a[0].is_null() && !a[1].is_null() && m::is_step_covered_by_rail(&step_of(&a[0]), &run(&a[1]))),
        "format_feed_work" => ok(m::format_feed_work(&run(&a[0])).to_json()),
        other => panic!("unknown case {other}"),
    });
}

/// A tool name as the JavaScript reads one: `String(name || "")`.
fn text_of(value: &Value) -> String {
    if bk_base::json::truthy(value) { js::string(value) } else { String::new() }
}
