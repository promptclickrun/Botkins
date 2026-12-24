//! The parts that read a state, against what the JavaScript answers: quiet hours, the Runs list of a routine, and what the
//! reminders say is waiting.

mod common;

use bk_base::{Json, Value};
use bk_core::Workspace;
use bk_routines::{
    notify::{first_line_of, in_quiet_hours},
    outside::Scope,
    reminders::waiting,
    routine_runs::{routine_run_detail, routine_runs},
};
use bk_state::{Bot, Chat, Rows, Run};
use common::{golden, same};
use std::sync::Arc;

#[test]
fn quiet_hours_and_first_lines_are_the_same() {
    let golden = golden("parts.json");
    for case in golden.list("quiet") {
        assert_eq!(in_quiet_hours(case.at("quiet"), case.at("at").as_i64().unwrap_or(0), case.text("zone")), case.yes("out"), "{case}");
    }
    for case in golden.list("lines") {
        let text = if case.yes("undef") { &Value::Null } else { case.at("text") };
        let max = case.at("max").as_u64().unwrap_or(0) as usize;
        assert_eq!(first_line_of(text, max), case.text("out").unwrap_or_default(), "{case}");
    }
}

/// Rows from a list of golden values.
fn rows<T: serde::de::DeserializeOwned>(list: &Value) -> Rows<T> {
    list.as_array().into_iter().flatten().map(|row| serde_json::from_value(row.clone()).expect("a row")).collect::<Vec<T>>().into()
}

/// A workspace that holds the bots, chats and runs of a golden state, the runs in the order they are listed.
fn world(bots: &Value, chats: &Value, runs: &Value) -> (tempfile::TempDir, Arc<Workspace>) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = common::workspace(&dir.path().join("data"));
    {
        let mut state = ws.write();
        for bot in bots.as_array().into_iter().flatten() {
            state.bots_mut().push(serde_json::from_value::<Bot>(bot.clone()).expect("a bot"));
        }
        // Messages and steps are rows of their own: they are not read with the document they belong to.
        for chat in chats.as_array().into_iter().flatten() {
            let mut kept: Chat = serde_json::from_value(chat.clone()).expect("a chat");
            kept.messages = rows(chat.at("messages"));
            state.push_chat(kept);
        }
        for run in runs.as_array().into_iter().flatten().rev() {
            let mut kept: Run = serde_json::from_value(run.clone()).expect("a run");
            kept.steps = rows(run.at("steps"));
            state.add_run(kept);
        }
    }
    (dir, ws)
}

#[test]
fn the_runs_list_of_a_routine_is_the_same() {
    let golden = golden("parts.json");
    let runs = golden.at("runs");
    let (_dir, ws) = world(&Value::Null, runs.at("chats"), runs.at("runs"));
    let state = ws.read();
    for case in runs.list("list") {
        same(case, Ok(routine_runs(&state, case.text("chat").unwrap_or_default(), case.at("limit")).unwrap_or(Value::Null)));
    }
    for case in runs.list("detail") {
        let reader = |run: &str, step: &str| Some(format!("full:{run}:{step}"));
        let read: Option<&bk_routines::routine_runs::StepReader<'_>> = if case.yes("withReader") { Some(&reader) } else { None };
        same(case, Ok(routine_run_detail(&state, case.text("chat").unwrap_or_default(), case.text("run").unwrap_or_default(), read).unwrap_or(Value::Null)));
    }
}

#[test]
fn what_waits_on_a_person_is_the_same() {
    let golden = golden("parts.json");
    let waits = golden.at("waiting");
    let state_of = waits.at("state");
    let (_dir, ws) = world(state_of.at("bots"), state_of.at("chats"), state_of.at("runs"));
    let state = ws.read();
    for case in waits.list("out") {
        let scope = if case.text("scope") == Some("narrow") {
            Scope { request: Box::new(|request| request.text("kind") != Some("secure")), run: Box::new(|run| run.task_id.is_none()) }
        } else {
            Scope::everything()
        };
        let requests: Vec<Value> = if case.yes("withRequests") { waits.list("requests").to_vec() } else { Vec::new() };
        let got = waiting(&state, &requests, case.at("now").as_i64().unwrap_or(0), &scope);
        same(case, Ok(Value::Array(got)));
    }
}

#[test]
fn the_asks_and_the_state_of_a_panel_are_checked_the_same() {
    let golden = golden("parts.json");
    let panels = golden.at("panels");
    for case in panels.list("asks") {
        let value = if case.yes("undef") { &Value::Null } else { case.at("value") };
        same(case, bk_routines::panels::clean_asks(value).map(|asks| Value::Array(asks.into_iter().map(Value::String).collect())));
    }
    for case in panels.list("states") {
        if let Some(fill) = case.at("fill").as_u64() {
            let value = bk_base::json!({"a": "x".repeat(fill as usize)});
            match case.text("err") {
                Some(error) => {
                    assert_eq!(bk_routines::panels::checked_state(&value).map_err(|error| error.message().to_owned()), Err(error.to_owned()), "fill {fill}")
                }
                None => assert_eq!(bk_routines::panels::checked_state(&value).ok(), Some(value), "fill {fill}"),
            }
            continue;
        }
        let value = if case.yes("undef") { &Value::Null } else { case.at("value") };
        same(case, bk_routines::panels::checked_state(value));
    }
}
