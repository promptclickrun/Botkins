//! Replays what the learning module answered: policies, recipes, proposals, evaluations and votes.

mod common;

use std::collections::HashMap;
use std::sync::Mutex;

use bk_base::{Json, JsonMut, Value, json};
use bk_proactive::learning::*;
use bk_proactive::verifier::{Reads, Upkeep, Verify, remember_read};
use common::{NOW, Scripted, arg, replay, text};

fn none(value: &Value) -> Option<&Value> {
    (!value.is_null()).then_some(value)
}

/// What the tests of the JavaScript look at of a learning state: the votes, the weights and the evaluation.
fn proj(learning: &Value) -> Value {
    let history = learning.list("history");
    let rows: Vec<Value> = history.iter().map(|row| json!([row.at("runId"), row.at("vote"), row.at("key")])).collect();
    let rows = if rows.len() <= 10 {
        Value::Array(rows)
    } else {
        let count = |vote: &str| history.iter().filter(|row| row.text("vote") == Some(vote)).count();
        json!({"n": rows.len(), "up": count("up"), "down": count("down"), "first": rows[..3].to_vec(), "last": rows[rows.len() - 3..].to_vec()})
    };
    json!({"rows": rows, "weights": learning.at("weights"), "evaluation": learning.at("evaluation")})
}

fn votes(list: &Value) -> Vec<(String, Option<String>)> {
    list.as_array().into_iter().flatten().map(|pair| (pair[0].as_str().unwrap_or_default().to_owned(), pair[1].as_str().map(str::to_owned))).collect()
}

fn gate(history: &Value) -> Value {
    if history.is_null() { json!({}) } else { json!({"learning": {"history": history, "weights": {}}}) }
}

fn evaluate(sets: &Value, input: &Value) -> Value {
    let facts = sets.list("facts").to_vec();
    let by_name = |name: &str| match input.at(name) {
        Value::String(key) => sets.at(key).clone(),
        other => other.clone(),
    };
    let proposals = match input.at("proposals") {
        Value::String(name) => sets.at("proposals").at(name).clone(),
        other => other.clone(),
    };
    let learning = by_name("learning");
    let mut reads = Reads::new();
    let no_check = input.flag("noCheck").unwrap_or(false);
    if !no_check {
        remember_read(&mut reads, "live-aaaaaaaaaaaaaaaaaaaa", sets.at("meta"), sets.at("result"));
    }
    let upkeep = Scripted { replies: Mutex::new(input.list("replies").to_vec()), calls: Mutex::new(Vec::new()), can_audit: None, enabled: true, model: true };
    let (aborted, stale) = (input.flag("aborted").unwrap_or(false), input.flag("stale").unwrap_or(false));
    let abort = move || aborted;
    let current = move || !stale;
    let bound: Mutex<Value> = Mutex::new(json!([]));
    let bind = |ids: &[String], bindings: &[Value]| *bound.lock().expect("test lock") = json!([ids, bindings]);
    let preview = |text: &str| -> String {
        let pattern = regex::Regex::new(r"https?://\S+").expect("a fixed pattern");
        pattern.replace_all(text, "[link]").into_owned()
    };
    let occurrence = |key: &str, _revision: &str| (key == "dentist").then(|| json!("due-1"));
    let options = Evaluate {
        private_training: input.flag("privateTraining").unwrap_or(false),
        operational_only: input.flag("operationalOnly").unwrap_or(false),
        person: input.text("person"),
        check_at: input.whole("checkAt"),
        preview: input.flag("preview").unwrap_or(false).then_some(&preview as &(dyn Fn(&str) -> String + Sync)),
        occurrence: input.flag("occurrence").unwrap_or(false).then_some(&occurrence as &bk_proactive::learning::Occurrence<'_>),
        aborted: &abort,
        current: stale.then_some(&current as &(dyn Fn() -> bool + Send + Sync)),
        now: NOW,
        bind_citations: Some(&bind),
        verify: Verify {
            reads: (!no_check).then_some(&reads),
            upkeep: Some(&upkeep as &dyn Upkeep),
            bot_id: "b1",
            preferences: None,
            feed_brief: None,
            context: None,
            time_zone: Some("UTC"),
            now: NOW,
            aborted: &abort,
            current: stale.then_some(&current as &(dyn Fn() -> bool + Send + Sync)),
        },
    };
    let recent = input.list("recent").to_vec();
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
    let result = runtime.block_on(evaluate_suggestions(&proposals, &facts, none(&learning), &recent, &options));
    json!({"result": result, "bound": bound.into_inner().expect("test lock")})
}

#[test]
fn learning_does_what_javascript_did() {
    let sets = common::cases("learning").into_iter().find(|case| case.f == "sets").and_then(|case| case.a.first().cloned()).unwrap_or(Value::Null);
    let _ = HashMap::<String, Value>::new();
    replay("learning", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "sets" => Some(Ok(Value::Null)),
            "fitPolicy" => Some(Ok(fit_policy(arg(a, 0).as_array().map_or(&[], Vec::as_slice), arg(a, 1)))),
            "skillCatalog" => Some(Ok(Value::Array(skill_catalog(arg(a, 0).as_array().map_or(&[], Vec::as_slice))))),
            "learningView" => Some(Ok(match arg(a, 0) {
                Value::Array(history) if !history.is_empty() => learning_view(Some(&json!({"history": history, "evaluation": {"trained": 4}}))),
                Value::Array(_) | Value::Null => learning_view(None),
                other => learning_view(Some(other)),
            })),
            "proposalsFrom" => Some(proposals_from(arg(a, 0)).map_err(|error| error.message().to_owned())),
            "normalizeVerification" => Some(Ok(normalize_verification(arg(a, 0)).unwrap_or(Value::Null))),
            "offerFrom" => Some(Ok(offer_from(arg(a, 0), none(arg(a, 1))).unwrap_or(Value::Null))),
            "sameSuggestion" => Some(Ok(same_suggestion(arg(a, 0), arg(a, 1), arg(a, 2).as_str()).into())),
            "signalPointer" => Some(Ok(signal_pointer(arg(a, 0)).into())),
            "reviewFrom" => Some(Ok(review_from(arg(a, 0), sets.list("facts"), NOW, &Reads::new()).unwrap_or(Value::Null))),
            "rememberSuggestion" | "rememberSuggestionPrivate" => {
                let private = case.f.ends_with("Private");
                let mut g = gate(arg(a, 0));
                let eligible = |row: &Value| !matches!(row.text("runId"), Some("r2" | "x7"));
                let mut out = Vec::new();
                for (n, run) in arg(a, 1).as_array().into_iter().flatten().enumerate() {
                    let mut example = json!({"method": "m", "sources": ["live"], "features": ["a"], "key": format!("k{n}"), "wording": format!("w{n}")});
                    if private {
                        example.put("vote", "up");
                    }
                    remember_suggestion(&mut g, run.as_str().unwrap_or_default(), &example, private.then_some(&eligible as &dyn Fn(&Value) -> bool));
                    out.push(proj(g.at("learning")));
                }
                Some(Ok(Value::Array(out)))
            }
            "rateSuggestion" | "rateSuggestionPrivate" => {
                let private = case.f.ends_with("Private");
                let mut learning = json!({"history": arg(a, 0).as_array().cloned().unwrap_or_default(), "weights": {"a": 1}});
                let eligible = |row: &Value| !matches!(row.text("runId"), Some("r2" | "x7"));
                let mut out = Vec::new();
                for (run, vote) in votes(arg(a, 1)) {
                    rate_suggestion(&mut learning, &run, vote.as_deref(), private.then_some(&eligible as &dyn Fn(&Value) -> bool));
                    out.push(proj(&learning));
                }
                Some(Ok(Value::Array(out)))
            }
            "privateLearning" => {
                let learning = json!({"history": arg(a, 0).as_array().cloned().unwrap_or_default()});
                Some(Ok(proj(&private_learning(&learning, &|row: &Value| !matches!(row.text("runId"), Some("r2" | "x7"))))))
            }
            "evaluate" => Some(Ok(evaluate(&sets, arg(a, 0)))),
            _ => {
                let _ = text(a, 0);
                None
            }
        }
    });
}
