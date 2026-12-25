//! cards.mjs against what the JavaScript answers.

mod common;

use bk_base::{Json, Value, json};
use bk_relay::cards::{self, Make};
use common::{Answer, check, load};

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn ok(value: Value) -> Answer {
    Ok(value)
}

fn strings(list: Vec<String>) -> Value {
    Value::Array(list.into_iter().map(Value::from).collect())
}

#[test]
fn cards_answer_as_the_javascript_does() {
    let cases = load("cards");
    assert!(cases.len() > 1000);
    let cards_made = cases.iter().filter(|case| case.text("fn") == Some("botCard") && !case.at("out").is_null()).count();
    let detailed = cases.iter().filter(|case| case.text("fn") == Some("botCard") && case.at("out").at("detail").is_object()).count();
    let over = cases.iter().filter(|case| case.at("out").yes("over")).count();
    assert!(cards_made > 250 && detailed > 180 && over > 20, "{cards_made} {detailed} {over}");
    for case in &cases {
        let args = case.at("args").as_array().cloned().unwrap_or_default();
        let arg = |at: usize| args.get(at).cloned().unwrap_or(Value::Null);
        let name = case.text("fn").unwrap_or_default();
        let got = match name {
            "graphemes" => ok(strings(bk_relay::text::graphemes(&bk_relay::text::coerce(&arg(0))))),
            "clipText" => ok(bk_relay::text::clip_text(&bk_relay::text::coerce(&arg(0)), arg(1).as_u64().unwrap_or(0) as usize).into()),
            "firstLine" => ok(cards::first_line(&bk_relay::text::coerce(&arg(0))).into()),
            "latestThought" => ok(cards::latest_thought(&bk_relay::text::coerce(&arg(0)), arg(1).as_u64().map_or(140, |max| max as usize)).into()),
            "stepKind" => ok(cards::step_kind(&bk_relay::text::coerce(&arg(0))).into()),
            "stepWords" => ok(cards::step_words(&arg(0)).into()),
            "defaultLook" => ok(cards::default_look(&arg(0))),
            "askOf" => ok(cards::ask_of(&arg(0)).map_or(Value::Null, Value::from)),
            "askDetail" => ok(cards::ask_detail(&arg(0))),
            "looksDangerous" => ok(cards::looks_dangerous(&arg(0)).into()),
            "endedWord" => ok(cards::ended_word(&arg(0)).into()),
            "lastBeat" => ok(bk_base::json::number(cards::last_beat(&arg(0)))),
            "rowTitle" => ok(cards::row_title(&arg(0), &arg(1), text(&arg(2))).into()),
            "sealedLength" => ok(cards::sealed_length(&arg(0)).into()),
            "taskTitleOf" => ok(cards::task_title_of(&arg(0), &arg(1), Some(&arg(2))).into()),
            "cardRows" => {
                let state = common::taken(&arg(0));
                let options = arg(2);
                let hidden: Vec<Value> = options.list("hidden").to_vec();
                let visible = |chat: &Value| !hidden.contains(chat.at("id"));
                let look = cards::Look {
                    now: options.number("now").unwrap_or(0.0),
                    linger: cards::CARD_LINGER_MS,
                    heartbeat: cards::CARD_HEARTBEAT_MS,
                    visible: &visible,
                };
                let rows = cards::card_rows(&state, arg(1).as_str(), &look);
                let next = cards::next_expiry(&rows, cards::CARD_LINGER_MS);
                let rows: Vec<Value> = rows
                    .iter()
                    .map(|row| {
                        let mut one = bk_base::Map::new();
                        one.insert("chat".into(), row.chat.at("id").clone());
                        if let Some(run) = row.run.filter(|run| run.has("id")) {
                            one.insert("run".into(), run.at("id").clone());
                        }
                        if let Some(request) = row.request.filter(|request| request.has("id")) {
                            one.insert("request".into(), request.at("id").clone());
                        }
                        one.insert("asked".into(), (if row.request.is_some() { row.asked as i64 } else { -1 }).into());
                        one.insert("working".into(), row.working.into());
                        if let Some(ended) = row.ended {
                            one.insert("ended".into(), bk_base::json::number(ended));
                        }
                        if let Some(stale) = row.stale_at {
                            one.insert("staleAt".into(), bk_base::json::number(stale));
                        }
                        Value::Object(one)
                    })
                    .collect();
                ok(json!({"rows": rows, "next": next.map_or(Value::Null, bk_base::json::number)}))
            }
            "botCard" => {
                let state = common::taken(&arg(0));
                let options = arg(2);
                let hidden: Vec<Value> = options.list("hidden").to_vec();
                let visible = |chat: &Value| !hidden.contains(chat.at("id"));
                let looks = options.at("looks").clone();
                let look = |id: &Value| looks.get(bk_relay::text::coerce(id)).cloned();
                let make = Make::new(options.number("now").unwrap_or(0.0), options.yes("previews"), &visible, &look);
                match cards::bot_card(&state, arg(1).as_str(), &make) {
                    None => ok(Value::Null),
                    Some(card) => ok(json!({
                        "state": card.state, "detail": card.detail.clone().unwrap_or(Value::Null), "relevance": card.relevance,
                        "expires": card.expires.map_or(Value::Null, bk_base::json::number), "marks": cards::card_marks(&card), "over": cards::card_over(&card.state),
                    })),
                }
            }
            other => panic!("unknown function {other}"),
        };
        check(case, name, got);
    }
}
