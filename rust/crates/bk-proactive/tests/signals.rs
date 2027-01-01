//! Replays what the signals of Botkins answered to a state of runs, tasks and requests.

mod common;

use std::collections::HashSet;

use bk_base::{Json, Value, json};
use bk_proactive::signals::*;
use common::{arg, replay, whole};

#[test]
fn signals_do_what_javascript_did() {
    let sets = common::cases("signals").into_iter().find(|case| case.f == "sets").and_then(|case| case.a.first().cloned()).unwrap_or(Value::Null);
    replay("signals", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "signals" => {
                let (runs, tasks) = (sets.list("runs"), sets.list("tasks"));
                let watch: Vec<&str> = arg(a, 2).as_array().into_iter().flatten().filter_map(Value::as_str).collect();
                let scope = arg(a, 4).as_str().unwrap_or_default().to_owned();
                let run = |run: &Value| match scope.as_str() {
                    "all" => true,
                    "some" => !matches!(run.text("chatId"), Some("c2" | "c7")),
                    _ => false,
                };
                let task = |task: &Value| match scope.as_str() {
                    "all" => true,
                    "some" => task.text("id") != Some("k3"),
                    _ => false,
                };
                let request = |request: &Value| match scope.as_str() {
                    "all" => true,
                    "some" => request.text("chatId") != Some("c2"),
                    _ => false,
                };
                let keep: HashSet<String> = arg(a, 5).as_array().into_iter().flatten().filter_map(|key| key.as_str().map(str::to_owned)).collect();
                let revisiting: Vec<String> = arg(a, 6).as_array().into_iter().flatten().filter_map(|key| key.as_str().map(str::to_owned)).collect();
                let scope = Scope { run: &run, task: &task, request: &request };
                Some(Ok(Value::Array(signals(runs, tasks, sets.list("requests"), &watch, whole(a, 3), &scope, &keep, &revisiting))))
            }
            "sets" => Some(Ok(Value::Null)),
            "runFailed" => Some(Ok(run_failed(arg(a, 0)).into())),
            "openSteps" => Some(Ok(open_steps(arg(a, 0)).into())),
            "latestRuns" => {
                let runs = if arg(a, 0).is_null() { &[][..] } else { sets.list("runs") };
                Some(Ok(Value::Array(latest_runs(runs).into_iter().map(|(chat, at)| json!([chat, runs[at].at("id")])).collect())))
            }
            _ => None,
        }
    });
}

#[test]
fn only_a_successful_retry_of_the_same_work_retires_a_failure() {
    let scope = Scope { run: &|run| run.text("chatId") != Some("hidden"), task: &|_| true, request: &|_| true };
    let runs = [
        json!({"id":"one","chatId":"a","taskId":"install","status":"Failed","finished":100}),
        json!({"id":"two","chatId":"a","taskId":"verify","status":"Failed","finished":110}),
        json!({"id":"three","chatId":"a","taskId":"install","status":"Completed","finished":120}),
        json!({"id":"four","chatId":"hidden","taskId":"verify","status":"Completed","finished":130}),
        json!({"id":"five","chatId":"a","taskId":"install","status":"Failed","finished":140}),
        json!({"id":"six","chatId":"a","scheduleId":"check","status":"Failed","finished":150}),
        json!({"id":"seven","chatId":"a","scheduleId":"check","status":"Completed","finished":160}),
        json!({"id":"eight","chatId":"a","taskId":"install","status":"Completed","finished":170,"stoppedOpen":true,"plan":{"open":1}}),
    ];
    let failures = |tasks: &[Value]| {
        signals(&runs, tasks, &[], &["runs"], 200, &scope, &HashSet::new(), &[])
            .into_iter()
            .filter_map(|s| s.text("key").filter(|k| k.starts_with("run:")).map(str::to_owned))
            .collect::<Vec<_>>()
    };
    assert_eq!(failures(&[]), ["run:two", "run:five"]);
    assert_eq!(failures(&[json!({"id":"verify","status":"done","updatedAt":180})]), ["run:five"]);
}
