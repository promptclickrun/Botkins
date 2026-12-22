//! Replays what the citation audit answered to many verdicts, with a scripted model.

mod common;

use bk_base::{Json, Value, json};
use bk_proactive::verifier::*;
use common::{NOW, Scripted, arg, facts, meta, replay, result, text};
use std::collections::HashMap;
use std::sync::Mutex;

fn digest(text: &str) -> String {
    bk_memory::guard::sha256_hex(text).chars().take(20).collect()
}

fn run_verify(sets: &Value, input: &Value) -> Value {
    let facts = facts();
    let by_id: HashMap<String, Value> = facts.iter().map(|fact| (fact.text("id").unwrap_or_default().to_owned(), fact.clone())).collect();
    let mut reads = Reads::new();
    if !input.flag("noCheck").unwrap_or(false) {
        let default = [json!({"id": "live-aaaaaaaaaaaaaaaaaaaa", "meta": meta(), "result": result()})];
        let list = if input.has("reads") { input.list("reads") } else { &default };
        for read in list {
            let mut data = read.at("result").clone();
            if let Some(fill) = read.object("fill") {
                let (ch, n) = (fill.get("ch").and_then(Value::as_str).unwrap_or("x"), fill.get("n").and_then(Value::as_u64).unwrap_or(0));
                bk_base::JsonMut::put(&mut data, "filler", ch.repeat(n as usize));
            }
            remember_read(&mut reads, read.text("id").unwrap_or_default(), read.at("meta"), &data);
        }
    }
    let candidates: Vec<Value> = match input.at("candidates") {
        Value::String(name) => sets.list(name).to_vec(),
        other => other.as_array().cloned().unwrap_or_default(),
    };
    let upkeep = Scripted {
        replies: Mutex::new(input.list("replies").to_vec()),
        calls: Mutex::new(Vec::new()),
        can_audit: input.flag("canAudit"),
        enabled: input.flag("enabled") != Some(false),
        model: input.flag("model") != Some(false),
    };
    let aborted = input.flag("aborted").unwrap_or(false);
    let stale = input.flag("stale").unwrap_or(false);
    let context = match input.number("contextFill") {
        Some(size) => Some(json!({"recall": ["x".repeat(size as usize)], "notes": "small note about the dentist"})),
        None => input.get("context").cloned(),
    };
    let abort = move || aborted;
    let current = move || !stale;
    let no_check = input.flag("noCheck").unwrap_or(false);
    let options = Verify {
        reads: (!no_check).then_some(&reads),
        upkeep: (!input.flag("noUpkeep").unwrap_or(false)).then_some(&upkeep as &dyn Upkeep),
        bot_id: "bot-1",
        preferences: input.get("preferences"),
        feed_brief: input.get("feedBrief"),
        context: context.as_ref(),
        time_zone: Some(input.text("timeZone").unwrap_or("Europe/Berlin")),
        now: NOW,
        aborted: &abort,
        current: stale.then_some(&current as &(dyn Fn() -> bool + Send + Sync)),
    };
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
    let decisions = runtime.block_on(verify_suggestions(&candidates, &by_id, &options));
    let mut sorted: Vec<(String, Value)> = decisions.into_iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let full = input.flag("fullPrompt").unwrap_or(false);
    let calls: Vec<Value> = upkeep
        .calls
        .lock()
        .expect("test lock")
        .iter()
        .map(|call| {
            let prompt = call.text("prompt").unwrap_or_default();
            let mut out = call.clone();
            bk_base::JsonMut::put(&mut out, "prompt", if full { prompt.to_owned() } else { digest(prompt) });
            out
        })
        .collect();
    json!({"decisions": sorted.into_iter().map(|(id, decision)| json!([id, decision])).collect::<Vec<_>>(), "calls": calls})
}

#[test]
fn verifier_does_what_javascript_did() {
    let sets = common::cases("verifier").into_iter().find(|case| case.f == "sets").and_then(|case| case.a.first().cloned()).unwrap_or(Value::Null);
    replay("verifier", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "sets" => Some(Ok(Value::Null)),
            "verify" => Some(Ok(run_verify(&sets, arg(a, 0)))),
            "successfulReadData" => Some(Ok(successful_read_data(arg(a, 0)).unwrap_or(Value::Null))),
            "eligibleRead" => Some(Ok(eligible_read(arg(a, 0)).into())),
            "copiesRecord" => {
                let facts = facts();
                let fact = &facts[arg(a, 1).as_u64().unwrap_or(0) as usize];
                let mut reads = Reads::new();
                if arg(a, 2).as_bool().unwrap_or(false) {
                    remember_read(&mut reads, "live-aaaaaaaaaaaaaaaaaaaa", &meta(), &result());
                }
                Some(Ok(copies_record(text(a, 0), fact, &reads).into()))
            }
            _ => None,
        }
    });
}
