//! Replays what the JavaScript answered for the pure rules of tasks, pipelines and limits
//! (tests/generate.mjs writes tests/golden/pure.json).

use std::path::PathBuf;

use bk_base::{Json, Value, json};
use bk_tasks::{
    limits::{at_limit, task_limit_field, task_limits},
    pipeline_rules::{
        entry_label, find_pipeline, gate_label, gate_needs_person, gate_waits_on, is_pipeline, next_stage, normalize_stage, normalize_stages, pipeline_id_of,
        pipeline_lanes, pipelines_for, send_back_stage, stage_index, stage_of, stage_progress, verdict_of,
    },
    text::{allowed_transition, format_details_diff},
};

fn golden() -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/pure.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON")
}

/// What Rust answers for one recorded call: a value (`Null` for `undefined` and `null` alike) or an error's message.
fn answer(name: &str, args: &[Value]) -> Result<Value, String> {
    let null = Value::Null;
    let arg = |index: usize| args.get(index).unwrap_or(&null);
    let said = |index: usize| arg(index).as_str().unwrap_or_default().to_owned();
    let list = |index: usize| arg(index).as_array().cloned().unwrap_or_default();
    let flag = |index: usize| arg(index).as_bool().unwrap_or(false);
    let made = |value: Option<Value>| Ok(value.unwrap_or(Value::Null));
    let refused = |error: bk_base::Error| error.to_string();
    match name {
        "taskLimitField" => task_limit_field(&said(0), arg(1)).map_err(refused),
        "taskLimits" => {
            let env = arg(1).clone();
            Ok(task_limits(arg(0), &move |key| env.text(key).map(str::to_owned)))
        }
        "atLimit" => Ok(at_limit(arg(0).as_i64().unwrap_or(0), arg(1).as_i64().unwrap_or(0)).into()),
        "allowedTransition" => Ok(allowed_transition(&said(0), &said(1)).into()),
        "formatDetailsDiff" => Ok(format_details_diff(&said(0), &said(1), 2800).into()),
        "formatDetailsDiffMax" => Ok(format_details_diff(&said(0), &said(1), arg(2).as_u64().unwrap_or(0) as usize).into()),
        "normalizeStage" => normalize_stage(arg(0), arg(1).as_u64().unwrap_or(0) as usize, flag(2)).map_err(refused),
        "normalizeStages" => normalize_stages(arg(0), flag(1)).map(Value::Array).map_err(refused),
        "isPipeline" => Ok(is_pipeline(arg(0)).into()),
        "pipelinesFor" => Ok(Value::Array(pipelines_for(&list(0), arg(1).as_str()))),
        "findPipeline" => made(find_pipeline(&list(0), &said(1))),
        "pipelineIdOf" => made(pipeline_id_of(arg(0), &list(1), &list(2)).map(Value::from)),
        "stageOf" => made(stage_of(arg(0), arg(1))),
        "stageIndex" => {
            let (index, count) = stage_index(Some(arg(0)).filter(|p| p.is_object()), arg(1).as_str().unwrap_or("\u{0}none"));
            Ok(json!({"index": index, "count": count}))
        }
        "nextStage" => made(next_stage(arg(0), arg(1).as_str().unwrap_or("\u{0}none"))),
        "sendBackStage" => made(send_back_stage(arg(0), arg(1).as_str().unwrap_or("\u{0}none"))),
        "verdictOf" => {
            let reply = if arg(0).is_null() { String::new() } else { arg(0).as_str().map_or_else(|| arg(0).to_string(), str::to_owned) };
            made(verdict_of(&reply).map(Value::from))
        }
        "gateLabel" => Ok(gate_label(arg(0)).into()),
        "entryLabel" => Ok(entry_label(arg(0)).into()),
        "pipelineLanes" => made(if arg(0).is_object() { pipeline_lanes(arg(0), &list(1)).map(Value::Array) } else { None }),
        "stageProgress" => {
            Ok(Value::Array(if arg(0).is_object() && arg(1).is_object() { stage_progress(arg(0), arg(1), arg(2).as_i64().unwrap_or(0)) } else { Vec::new() }))
        }
        "gateWaitsOn" => Ok(gate_waits_on(arg(0), &said(1)).into()),
        "gateNeedsPerson" => Ok(gate_needs_person(arg(0)).into()),
        other => panic!("no replay for {other}"),
    }
}

#[test]
fn the_pure_rules_answer_as_the_javascript_did() {
    let cases = golden();
    assert!(cases.len() > 500, "the golden file has {} cases", cases.len());
    let mut failures = Vec::new();
    for case in &cases {
        let name = case.text("fn").expect("a name");
        let args = case.list("args");
        let expected = case
            .get("error")
            .map(|error| Err(error.as_str().unwrap_or_default().to_owned()))
            .unwrap_or_else(|| Ok(case.get("ok").cloned().unwrap_or(Value::Null)));
        let got = answer(name, args);
        let same = match (&expected, &got) {
            // Compared as text, so the order of a record's fields counts too.
            (Ok(a), Ok(b)) => serde_json::to_string(a).ok() == serde_json::to_string(b).ok(),
            (Err(a), Err(b)) => a == b,
            _ => false,
        };
        if !same {
            failures.push(format!("{name}({}): expected {expected:?}, got {got:?}", Value::Array(args.to_vec())));
        }
    }
    assert!(failures.is_empty(), "{} of {} differ:\n{}", failures.len(), cases.len(), failures.iter().take(25).cloned().collect::<Vec<_>>().join("\n"));
}
