//! Replays what the trace module answered, on real folders.

mod common;

use std::fs;

use bk_base::{Json, Value, json};
use bk_proactive::traces::*;
use common::{arg, replay, text, whole};

const NOW: i64 = 1_797_876_000_000;
const DAY: i64 = 86_400_000;

fn cap_input(sets: &Value, i: i64) -> Value {
    let many = sets.at("inputs").at("many").clone();
    let mut out = many.clone();
    bk_base::JsonMut::put(&mut out, "id", format!("trc_big{i}"));
    bk_base::JsonMut::put(&mut out, "runId", format!("run-big{i}"));
    bk_base::JsonMut::put(&mut out, "at", NOW - (40 - i) * 60_000);
    let candidates: Vec<Value> = many
        .list("candidates")
        .iter()
        .map(|candidate| {
            let mut own = candidate.clone();
            bk_base::JsonMut::put(&mut own, "title", format!("{}{i}", "T".repeat(110)));
            bk_base::JsonMut::put(&mut own, "body", "B".repeat(230));
            own
        })
        .collect();
    bk_base::JsonMut::put(&mut out, "candidates", candidates);
    out
}

fn digest_of(text: &str) -> String {
    bk_memory::guard::sha256_hex(text).chars().take(20).collect()
}

fn scenario(sets: &Value, input: &Value) -> Value {
    let dir = tempfile::tempdir().expect("temp folder");
    let known = |bot: &str| matches!(bot, "bot-1" | "bot-2");
    let store = Store { dir: dir.path(), known: &known };
    struct Board;
    impl Cards for Board {
        fn text(&self, bot: &str, entry: &Value) -> String {
            // The one card of the scenarios, as the JavaScript's board shows it.
            if bot == "bot-1" && entry.at("delivery").text("itemId") == Some("item-9") && entry.text("runId").is_none_or(|run| run == "run-3") {
                "Card words here and more".into()
            } else {
                String::new()
            }
        }
    }
    let mut out = Vec::new();
    for op in input.list("ops") {
        let bot = op.text("bot").unwrap_or("bot-1");
        let now = op.whole("now").unwrap_or(NOW);
        let quiet = op.flag("quiet").unwrap_or(false);
        let error = |error: bk_base::Error| json!({"err": error.message()});
        let result: Value = match op.text("op").unwrap_or_default() {
            "append" => {
                let given = match op.at("input") {
                    Value::String(name) => sets.at("inputs").at(name).clone(),
                    other => other.clone(),
                };
                match append_trace(&store, bot, &given, now) {
                    Ok(record) => json!({"r": record}),
                    Err(e) => error(e),
                }
            }
            "read" => {
                let person = if op.has("person") { op.text("person") } else { Some("owner") };
                match read_traces(&store, bot, now, person, true) {
                    Ok(list) => json!({"r": list}),
                    Err(e) => error(e),
                }
            }
            "query" => match query_traces(&store, &Board, bot, op.at("query"), now) {
                Ok(list) => json!({"r": list}),
                Err(e) => error(e),
            },
            "find" => match find_trace(&store, bot, op.at("runId"), now) {
                Ok(found) => json!({"r": found}),
                Err(e) => error(e),
            },
            "prune" => match prune_traces(&store, bot, now) {
                Ok(text) => json!({"r": text}),
                Err(e) => error(e),
            },
            "pruneAll" => json!({"r": prune_all_traces(&store, &["bot-1".into(), "bot-2".into()], now)}),
            "retained" => match read_retained_traces_raw(&store, bot, now) {
                Ok(text) => json!({"r": text}),
                Err(e) => error(e),
            },
            "rawWrite" => {
                let body = match op.whole("fill") {
                    Some(size) => "x".repeat(size as usize),
                    None => op.text("text").unwrap_or_default().to_owned(),
                };
                match store.write_raw(bot, &body) {
                    Ok(()) => json!({"r": null}),
                    Err(e) => error(e),
                }
            }
            "raw" => match store.read_raw(bot) {
                Ok(text) => json!({"r": text}),
                Err(e) => error(e),
            },
            "rawFile" => {
                let folder = dir.path().join("memory").join(bot);
                fs::create_dir_all(&folder).expect("folder");
                fs::write(folder.join("traces.jsonl"), op.text("text").unwrap_or_default()).expect("file");
                json!({"r": null})
            }
            "link" => {
                let folder = dir.path().join("memory").join(bot);
                fs::create_dir_all(&folder).expect("folder");
                fs::write(dir.path().join("elsewhere"), "{}").expect("file");
                #[cfg(unix)]
                std::os::unix::fs::symlink(dir.path().join("elsewhere"), folder.join("traces.jsonl")).expect("link");
                json!({"r": null})
            }
            "cap" => {
                for i in 0..op.whole("n").unwrap_or(0) {
                    let _ = append_trace(&store, "bot-1", &cap_input(sets, i), now);
                }
                json!({"r": null})
            }
            other => panic!("no such op {other}"),
        };
        out.push(if quiet && result.get("r").is_some() { json!({"r": null}) } else { result });
    }
    let mut files = bk_base::Map::new();
    for bot in ["bot-1", "bot-2"] {
        let path = dir.path().join("memory").join(bot).join("traces.jsonl");
        if let Ok(body) = fs::read_to_string(&path) {
            let shown = if body.chars().count() < 3000 {
                json!(body)
            } else {
                json!({"bytes": body.len(), "lines": body.split('\n').count(), "digest": digest_of(&body)})
            };
            files.insert(bot.into(), shown);
        }
    }
    json!({"out": out, "files": files})
}

#[test]
fn traces_do_what_javascript_did() {
    let sets = common::cases("traces").into_iter().find(|case| case.f == "sets").and_then(|case| case.a.first().cloned()).unwrap_or(Value::Null);
    replay("traces", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "sets" => Some(Ok(Value::Null)),
            "scenario" => Some(Ok(scenario(&sets, arg(a, 0)))),
            "safeFetchedUrl" => Some(Ok(safe_fetched_url(arg(a, 0)).into())),
            "extractFetchedUrl" => Some(Ok(extract_fetched_url(text(a, 0), arg(a, 1), arg(a, 2)).into())),
            "tracePreview" => Some(Ok(trace_preview(arg(a, 0).as_str().unwrap_or_default(), whole(a, 1) as usize).into())),
            "makeUlid" => {
                let id = make_ulid(arg(a, 0).as_f64().unwrap_or(0.0) as i64);
                let alphabet = id.chars().all(|c| "0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(c));
                Some(Ok(json!({"len": id.len(), "prefix": id[..10], "ok": alphabet && id.len() == 26})))
            }
            "buildTraceRecord" => Some(Ok(build_trace_record(text(a, 0), arg(a, 1), NOW))),
            "sanitizeTracesRaw" => {
                // The raw text of the five first inputs, as the generator built it.
                let inputs = sets.at("inputs");
                let raw: String = ["plain", "second", "feed", "old", "member"]
                    .iter()
                    .map(|name| {
                        format!("{}\n", bk_base::js::stringify(&build_trace_record("bot-1", inputs.at(name), inputs.at(name).whole("at").unwrap_or(NOW))))
                    })
                    .collect();
                let local = arg(a, 1).as_bool().unwrap_or(true);
                let result = match arg(a, 1).as_str() {
                    Some("map") => sanitize_traces_raw(
                        "bot-1",
                        &raw,
                        NOW,
                        Some(&|id| (id == "chat-1").then(|| "chat-new".to_owned())),
                        Some(&|id| (id == "run-1").then(|| "run-new".to_owned())),
                        true,
                    ),
                    _ if arg(a, 0).as_str() == Some("") => sanitize_traces_raw("bot-1", "", NOW, None, None, true),
                    _ => sanitize_traces_raw("bot-1", &raw, NOW, None, None, local),
                };
                let _ = DAY;
                Some(Ok(result.into()))
            }
            _ => None,
        }
    });
}
