//! The golden scenarios of canvas.mjs, activity.mjs and transcript.mjs: events happen to a run, a chat
//! and a turn, each at a time of its own, and what is left is compared.

use bk_base::{Json, JsonMut, Map, Value, js, time::with_now};
use bk_state::{Chat, Run};
use bk_talk::{
    Live, ThinkingBlock,
    activity::{self, Binding},
    canvas, transcript,
};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::common::*;

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn block_of(value: &Value) -> Option<ThinkingBlock> {
    value.is_object().then(|| ThinkingBlock {
        id: value.at("id").as_str().unwrap_or_default().to_owned(),
        bot_id: text(value.at("botId")),
        before: value.at("before").as_str().unwrap_or_default().to_owned(),
        started: value.at("started").as_i64().unwrap_or(0),
        text: value.at("text").as_str().unwrap_or_default().to_owned(),
        overflow: value.at("overflow").as_bool().unwrap_or(false),
        finished: value.at("finished").as_i64(),
    })
}

/// Sets the fields of a turn that a scene names; null clears an optional one.
fn apply(live: &mut Live, patch: &Value) {
    let Some(fields) = patch.as_object() else { return };
    for (key, value) in fields {
        match key.as_str() {
            "stream" => live.stream = value.as_str().unwrap_or_default().to_owned(),
            "streamTime" => live.stream_time = value.as_i64(),
            "streamMessage" => live.stream_message = (!value.is_null()).then(|| value.clone()),
            "sourceText" => live.source_text = text(value),
            "sourceMessageId" => live.source_message_id = (!value.is_null()).then(|| value.clone()),
            "speaker" => live.speaker = text(value),
            "thinking" => live.thinking = value.as_str().unwrap_or_default().to_owned(),
            "thinkingBlock" => live.thinking_block = block_of(value),
            "lastProgressAt" => live.last_progress_at = value.as_i64(),
            "liveCheck" => live.live_check = value.as_bool().unwrap_or(false),
            "replyFrom" => live.reply_from = value.as_u64().map(|n| n as usize),
            "cacheState" => live.cache_state = (!value.is_null()).then(|| value.clone()),
            other => panic!("a scene sets {other}"),
        }
    }
}

fn block_json(block: Option<&ThinkingBlock>) -> Value {
    block.map_or(
        Value::Null,
        |b| json!({ "id": b.id, "botId": b.bot_id, "before": b.before, "started": b.started, "text": b.text, "overflow": b.overflow, "finished": b.finished }),
    )
}

fn task_json(live: &Live) -> Value {
    json!({
        "stream": live.stream, "streamTime": live.stream_time, "streamMessage": live.stream_message, "sourceText": live.source_text, "sourceMessageId": live.source_message_id,
        "speaker": live.speaker, "thinking": live.thinking, "thinkingBlock": block_json(live.thinking_block.as_ref()), "lastProgressAt": live.last_progress_at,
        "liveCheck": live.live_check, "replyFrom": live.reply_from, "cacheState": live.cache_state,
    })
}

/// A long text as its length (in UTF-16 units) and its hash, as the generator keeps one.
fn shrunk(value: &Value) -> Value {
    match value {
        Value::String(text) if js::len(text) > 300 => {
            json!({ "len": js::len(text), "sha256": Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>() })
        }
        Value::Array(items) => Value::Array(items.iter().map(shrunk).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), shrunk(item))).collect::<Map>()),
        other => other.clone(),
    }
}

/// A value with its fields in order, so that two of them compare whatever order their documents wrote them in.
fn sorted(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|key| (key.clone(), sorted(&map[key]))).collect::<Map>())
        }
        Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
        other => other.clone(),
    }
}

fn scrub(text: &str) -> String {
    text.replace("SECRET", "***")
}

/// `{ "$each": [count, field, row] }` is a list of `count` copies of `row`, each with its place (from 1) in `field`.
fn expand(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        Value::Object(map) => {
            if let Some(Value::Array(pad)) = map.get("$pad") {
                let (text, length, fill) = (pad[0].as_str().unwrap_or_default(), pad[1].as_u64().unwrap_or(0) as usize, pad[2].as_str().unwrap_or_default());
                let missing = length.saturating_sub(js::len(text));
                return Value::String(format!("{text}{}", fill.repeat(missing)));
            }
            if let Some(Value::Array(each)) = map.get("$each") {
                let (count, field) = (each[0].as_u64().unwrap_or(0), each[1].as_str().unwrap_or_default());
                return Value::Array(
                    (1..=count)
                        .map(|place| {
                            let mut row = each[2].clone();
                            row.put(field, place);
                            row
                        })
                        .collect(),
                );
            }
            Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item))).collect::<Map>())
        }
        other => other.clone(),
    }
}

fn play(scene: &Value) -> Value {
    let mut run: Run = run(scene.at("run"));
    let mut chat: Option<Chat> = scene.get("chat").filter(|chat| !chat.is_null()).map(chat);
    let has_task = scene.get("task").is_some_and(|task| !task.is_null());
    let mut live = Live::new();
    apply(&mut live, scene.at("task"));
    let mut rets = Vec::new();
    let mut notifies = Vec::new();
    let events = expand(scene.at("events"));
    for event in list(&events) {
        let now = event.at("now").as_i64().unwrap_or(0);
        let mut notified = 0;
        let ret: Value = with_now(now, || {
            let kind = event.at("type").as_str().unwrap_or_default();
            let agent = event.text("agentId");
            match event.at("op").as_str().unwrap_or_default() {
                "canvas" => canvas::record_canvas(&mut run, chat.as_mut(), has_task.then_some(&mut live), kind, event.at("data"), agent).into(),
                "activity" => {
                    let scrubber: &dyn Fn(&str) -> String = &scrub;
                    activity::record_activity(
                        &mut run,
                        &mut live,
                        kind,
                        event.at("data"),
                        agent,
                        &mut || notified += 1,
                        event.truthy("scrub").then_some(scrubber),
                    );
                    Value::Null
                }
                "bridge" => {
                    activity::mark_bridge_managed(&mut live);
                    Value::Null
                }
                "associate" => {
                    activity::associate_helper(
                        &mut run,
                        &mut live,
                        event.at("instance").as_str().unwrap_or_default(),
                        event.at("toolCallId").as_str().unwrap_or_default(),
                    );
                    Value::Null
                }
                "helper_id" => activity::helper_id(&run, &live, event.at("instance").as_str().unwrap_or_default()).map_or(Value::Null, Value::from),
                "bind" => {
                    let args = event.get("args").filter(|args| !args.is_null());
                    let binding = Binding { tool_name: event.text("toolName"), tool_call_id: event.text("toolCallId"), args };
                    activity::bind_rail_step(
                        &mut run,
                        &mut live,
                        event.at("list").as_str().unwrap_or_default(),
                        event.at("index").as_u64().unwrap_or(0) as usize,
                        binding,
                    );
                    Value::Null
                }
                "progress" => {
                    canvas::record_progress(&mut live, event.at("streaming").as_bool().unwrap_or(false));
                    Value::Null
                }
                "finish_canvas" => {
                    canvas::finish_canvas(&mut run);
                    Value::Null
                }
                "close_route" => {
                    canvas::close_route(&mut run, event.at("at").as_i64());
                    Value::Null
                }
                "commit" => {
                    if let Some(chat) = chat.as_mut() {
                        transcript::commit_interim(chat, &mut run, &mut live);
                    }
                    Value::Null
                }
                "finish_reply" => {
                    if let Some(chat) = chat.as_mut() {
                        transcript::finish_reply(chat, &run, &mut live, event.text("final"));
                    }
                    Value::Null
                }
                "whole" => {
                    transcript::whole_message(&mut live, event.at("data"));
                    Value::Null
                }
                "task" => {
                    apply(&mut live, event.at("patch"));
                    Value::Null
                }
                "committed" => Value::Array(
                    chat.as_ref().map(|chat| transcript::committed_interims(chat, &run, &live)).unwrap_or_default().into_iter().map(Value::from).collect(),
                ),
                "thinking" => live.thinking.clone().into(),
                "has_committed" => chat.as_ref().is_some_and(|chat| transcript::has_committed_interim(chat, &run, &live)).into(),
                "live_reasoning" => {
                    let found = canvas::live_reasoning(&run, &live);
                    if found.is_empty() && !run.extra.at("reasoning").is_array() { Value::Null } else { Value::Array(found) }
                }
                "visible" => activity::visible_activity(&run),
                other => panic!("unknown event {other}"),
            }
        });
        rets.push(ret);
        notifies.push(notified);
    }
    let mut whole = run.whole();
    let part = |key: &str| whole.get(key).cloned().unwrap_or(Value::Null);
    let mut chat_json = chat.as_ref().map_or(Value::Null, Chat::whole);
    let raw = chat.as_ref().map_or(Value::Null, |chat| {
        Value::Array((0..chat.messages.len()).map(|i| transcript::raw_segment_text(&live, chat, i).map_or(Value::Null, Value::from)).collect())
    });
    let ordered = json!({
        "reasoning": part("reasoning"), "agents": part("agents"), "usage": part("usage"), "contextBreakdown": part("contextBreakdown"), "route": part("route"),
        "context": chat_json.get("context").cloned().unwrap_or(Value::Null), "thinkingBlock": block_json(live.thinking_block.as_ref().filter(|_| has_task)),
        "usedTools": part("usedTools"), "calls": part("calls"),
    });
    // Each of these is kept once, in its own order, and not again in the run and the chat.
    for key in ["reasoning", "agents", "usage", "contextBreakdown", "route", "usedTools", "calls"] {
        whole.drop_field(key);
    }
    if chat_json.is_object() {
        chat_json.drop_field("context");
        // The frozen JS scenes predate the Link group-size field and only
        // finish single-part replies. Verify the additive field explicitly
        // before comparing every legacy field, including interim flags.
        if let Some(messages) = chat_json.get_mut("messages").and_then(Value::as_array_mut) {
            for row in messages {
                if row.has("answerPartCount") {
                    assert_eq!(row.text("role"), Some("assistant"));
                    assert!(!row.truthy("interim"));
                    assert_eq!(row.at("answerPartCount"), 1);
                    row.drop_field("answerPartCount");
                }
            }
        }
    }
    json!({
        "state": { "rets": rets, "notifies": notifies, "run": whole, "chat": chat_json, "task": if has_task { task_json(&live) } else { Value::Null }, "raw": raw },
        "ordered": ordered,
    })
}

/// What the scenario left, in a form where the order of a document's own fields does not matter, and
/// the order of what this code writes does.
fn judge(value: &Value, scene: &Value) -> Value {
    if scene.truthy("shrink") {
        return json!({ "state": sorted(&shrunk(value.at("state"))), "ordered": shrunk(value.at("ordered")) });
    }
    let mut value = value.clone();
    if scene.truthy("ends") && value.at("ordered").at("usage").is_object() {
        let requests = value.at("ordered").at("usage").list("requests").to_vec();
        let ends = json!({ "length": requests.len(), "first": requests.first(), "last": requests.last() });
        value.put("ordered", {
            let mut ordered = value.at("ordered").clone();
            ordered.put("usage", {
                let mut usage = ordered.at("usage").clone();
                usage.put("requests", ends);
                usage
            });
            ordered
        });
    }
    let value = &value;
    let mut out = Map::new();
    out.insert("state".into(), sorted(value.at("state")));
    out.insert("ordered".into(), value.at("ordered").clone());
    Value::Object(out)
}

#[test]
fn scenes() {
    replay("scenes", |f, a| match f {
        "scene" => ok(judge(&play(&a[0]), &a[0])),
        "answer_receipt" => maybe(transcript::answer_receipt(&a[0], &a[1])),
        other => panic!("unknown case {other}"),
    });
}
