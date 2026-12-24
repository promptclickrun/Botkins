//! The golden cases of tool-kind, model-switch, chat-times, human-mentions, keep-moving and groups.

use std::collections::VecDeque;

use bk_base::{Json, Value};
use bk_state::{Chat, Run};
use bk_talk::{
    chat_times::backfill_chat_times,
    groups, human_mentions,
    keep_moving::{self, Chain},
    model_switch::{self, Switch},
    tool_kind::{is_lookup_tool, tool_kind},
};
use serde_json::json;

use crate::common::*;

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

#[test]
fn small() {
    replay_with("small", &["model_switch_message"], |f, a| match f {
        "tool_kind" => ok(tool_kind(a[0].as_str().unwrap_or_default()).map_or(Value::Null, Value::from)),
        "is_lookup_tool" => ok(is_lookup_tool(a[0].as_str().unwrap_or_default())),
        "effort_word" => ok(model_switch::effort_word(a[0].as_str().unwrap_or_default())),
        "model_switch_name" => ok(model_switch::model_switch_name(&a[0], list(&a[1]))),
        "same_choice" => ok(model_switch::same_choice(&a[0], &a[1])),
        "model_switch_labels" => {
            let (from, to) = model_switch::model_switch_labels(&a[0], &a[1], list(&a[2]));
            ok(json!({ "from": from, "to": to }))
        }
        "model_switch_message" => {
            let options = &a[2];
            let switch = Switch {
                catalog: list(options.at("catalog")),
                cause: options.text("cause").unwrap_or("picker"),
                time: options.at("time").as_i64(),
                scope: options.text("scope"),
                next: options.truthy("next"),
            };
            ok(model_switch::model_switch_message(&a[0], &a[1], switch).map_or(Value::Null, |message| json(&message)))
        }
        "is_model_switch" => ok(model_switch::is_model_switch(&message(&json!({ "role": "command", "modelSwitch": a[0].at("modelSwitch") })))),
        "backfill_chat_times" => {
            let mut chats: Vec<Chat> = list(&a[0]).iter().map(chat).collect();
            let runs: Vec<Run> = list(&a[1]).iter().filter(|run| !run.is_null()).map(run).collect();
            let refs: Vec<&Run> = runs.iter().collect();
            backfill_chat_times(&mut chats, &refs);
            ok(Value::Array(
                chats.iter().map(|chat| json!({ "id": chat.id, "createdAt": chat.created_at, "completedAt": chat.extra.at("completedAt") })).collect(),
            ))
        }
        "find_human_mentions" => {
            ok(Value::Array(human_mentions::find_human_mentions(&a[0], &a[1], a[2].as_str()).iter().map(human_mentions::Person::to_json).collect()))
        }
        "mention_title" => ok(human_mentions::mention_title(a[0].as_str())),
        "asks_user" => ok(keep_moving::asks_user(a[0].as_str().unwrap_or_default())),
        "names_next_step" => ok(keep_moving::names_next_step(a[0].as_str().unwrap_or_default())),
        "stall_note" => ok(keep_moving::STALL_NOTE),
        "max_continuations" => ok(keep_moving::MAX_CONTINUATIONS),
        "open_steps" => ok(Value::Array(keep_moving::open_steps(&a[0]).into_iter().cloned().collect())),
        "open_signature" => ok(keep_moving::open_signature(&list(&a[0]).iter().collect::<Vec<_>>())),
        "plan_note" => ok(keep_moving::plan_note(&list(&a[0]).iter().collect::<Vec<_>>(), a[1].as_u64().unwrap_or(0) as usize)),
        "next_move" => {
            let chain = Chain {
                count: a[2].at("count").as_u64().unwrap_or(0) as usize,
                stalls: a[2].at("stalls").as_u64().unwrap_or(0) as usize,
                signature: a[2].text("signature").map(str::to_owned),
            };
            ok(keep_moving::next_move(a[0].as_str().unwrap_or_default(), &a[1], &chain, a[3].as_bool().unwrap_or(false)).to_json())
        }
        "sender_key" => ok(keep_moving::sender_key(&a[0])),
        "mergeable" => ok(keep_moving::mergeable(&a[0])),
        "take_batch" => {
            let mut queue: VecDeque<Value> = list(&a[0]).iter().cloned().collect();
            let (first, rest) = keep_moving::take_batch(&mut queue, &|item| !item.truthy("refuse"));
            let mut out = serde_json::Map::new();
            if let Some(first) = first {
                out.insert("first".into(), first);
            }
            out.insert("rest".into(), Value::Array(rest));
            out.insert("left".into(), Value::Array(queue.into_iter().collect()));
            ok(Value::Object(out))
        }
        "merged_prompt" => {
            let parts: Vec<String> = list(&a[0]).iter().map(|part| part.as_str().unwrap_or_default().to_owned()).collect();
            ok(keep_moving::merged_prompt(&parts, a[1].as_str()))
        }
        "is_group" => ok(groups::is_group(&chat(&a[0]))),
        "member_session_id" => ok(groups::member_session_id(&chat(&a[0]), a[1].as_str().unwrap_or_default())),
        "mentioned" => {
            ok(Value::Array(groups::mentioned(&chat(&a[0]), &bots(&a[1]), a[2].as_str().unwrap_or_default()).iter().map(|bot| bot.id.clone().into()).collect()))
        }
        "responders" => ok(Value::Array(
            groups::responders(&chat(&a[0]), &bots(&a[1]), a[2].as_str().unwrap_or_default()).iter().map(|bot| bot.id.clone().into()).collect(),
        )),
        "woken_by" => {
            let bots = bots(&a[1]);
            let woken = groups::woken_by(&chat(&a[0]), &bots, a[2].text("id").unwrap_or_default(), a[3].as_str().unwrap_or_default());
            ok(woken.iter().map(|bot| Value::from(bot.id.clone())).collect::<Vec<_>>())
        }
        "validate_topic_channel" => ok(groups::validate_topic_channel(&a[0], &a[1], &a[2]).err().map_or(Value::Null, |error| error.message().into())),
        "project_responder" => {
            let bots = bots(&a[1]);
            ok(groups::project_responder(&chat(&a[0]), &bots, a[2].as_str()).map_or(Value::Null, |bot| bot.id.clone().into()))
        }
        "project_chat_instructions" => ok(groups::project_chat_instructions(&bot(&a[0]), &bots(&a[1]), Some(&a[2]))),
        "group_instructions" => ok(groups::group_instructions(&bot(&a[0]), &bots(&a[1]), &chat(&a[2]))),
        "catch_up" => {
            let speaker = |message: &bk_state::Message| message.extra.text("_who").unwrap_or_default().to_owned();
            ok(groups::catch_up(&chat(&a[0]), &bot(&a[1]), &bots(&a[2]), &speaker, a[3].as_u64().map(|since| since as usize)))
        }
        "unseen_messages" => {
            let chat = chat(&a[0]);
            ok(Value::Array(
                groups::unseen_messages(&chat, a[1].as_f64().unwrap_or(0.0), a[2].as_f64()).iter().map(|message| message.extra.at("n").clone()).collect(),
            ))
        }
        "mark_seen" => {
            let mut chat = chat(&a[0]);
            groups::mark_seen(&mut chat, a[1].as_str().unwrap_or_default());
            ok(chat.extra.at("members").clone())
        }
        "mark_seen_at" => {
            let mut chat = chat(&a[0]);
            groups::mark_seen_at(&mut chat, a[1].as_str().unwrap_or_default(), a[2].as_f64());
            ok(chat.extra.at("members").clone())
        }
        "call_flow" => {
            let mut run = run(&a[0]);
            let mut results: Vec<Option<usize>> = Vec::new();
            for op in list(&a[1]) {
                let which = op.at("which").as_u64().and_then(|which| results.get(which as usize).copied().flatten());
                match op.text("op") {
                    Some("begin") => {
                        let caller = groups::Caller {
                            via: op.at("caller").get("via").cloned(),
                            from_bot_id: op.at("caller").text("fromBotId").map(str::to_owned),
                            from_name: op.at("caller").text("fromName").map(str::to_owned),
                        };
                        results.push(groups::begin_call(
                            &mut run,
                            &bot(op.at("bot")),
                            &caller,
                            op.at("now").as_i64().unwrap_or(0),
                            op.at("nth").as_u64().unwrap_or(1) as usize,
                        ));
                    }
                    Some("end") => groups::end_call(&mut run, which, op.text("status").unwrap_or_default(), op.at("finished").as_i64().unwrap_or(0)),
                    _ => groups::note_call_model(&mut run, which, op.at("model")),
                }
            }
            let calls = run.extra.at("calls").clone();
            let results: Vec<Value> = results.iter().map(|at| at.and_then(|at| calls.get(at).cloned()).unwrap_or(Value::Null)).collect();
            let mut out = serde_json::Map::new();
            out.insert("results".into(), Value::Array(results));
            if !calls.is_null() {
                out.insert("calls".into(), calls);
            }
            ok(Value::Object(out))
        }
        other => panic!("unknown case {other}"),
    });
}
