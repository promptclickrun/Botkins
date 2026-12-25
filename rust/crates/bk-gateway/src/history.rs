//! The start of a conversation that was compacted, and the request that asks for its summary.
//!
//! The engine opens such a conversation with one message: the summary, and the newest messages as
//! text. How much of them it keeps is one setting for all chats, a summary that was written ahead of
//! time doesn't follow it, and each tool result in it is cut to 1,250 characters. The person's
//! setting is a share of each chat's own window. So the session that a request belongs to is asked
//! what this message is to hold ([`HistoryHook`]), as it is asked about tool results.
//!
//! The session is also told what each summary covers, because what isn't in it must stay.

use std::{future::Future, pin::Pin};

use bk_base::{Json, Value, json};

use crate::{
    request_prompt::{Api, is_system},
    results::{Step, at_path},
};

/// How the engine (2.3.2) opens a compacted conversation, up to its summary's text.
pub const CHECKPOINT_OPENS: &str = "<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.\n\n<summary>\n";
/// And how that message ends. The engine may add a notice of its own after it.
pub const CHECKPOINT_CLOSES: &str = "\n</conversation-checkpoint>";
/// How the message begins that asks for a summary: the first one, and one that takes in an earlier one.
pub const SUMMARY_PROMPTS: [&str; 2] = [
    "You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.",
    "Update the existing checkpoint in the conversation above into one consolidated summary.",
];
/// Asked after a summary that didn't follow the template.
const SUMMARY_NUDGE: &str = "The previous response did not fill in the required summary template.";
/// An image's place in the count, whatever its file's size.
const IMAGE_BYTES: usize = 4_800;
/// What goes along with a request and isn't text that a model reads.
const SEALED: [&str; 3] = ["encrypted_content", "signature", "cache_control"];

/// The newest thing a request holds: how far a summary reaches.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Covers {
    /// The result of this tool call.
    Call(String),
    /// A message with this text.
    Text(String),
}

/// What a session is asked about one of its requests.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HistoryAsk {
    /// The message that a compacted conversation starts with, as the engine wrote it.
    pub checkpoint: Option<String>,
    /// Whether the request asks for a summary.
    pub summary: bool,
    /// For a request that asks for a summary: the newest thing the summary will have read.
    pub covers: Option<Covers>,
    /// How many bytes of text the model reads in the request, all in all.
    pub bytes: usize,
    /// The most the reply may be, in tokens.
    pub reply: u64,
}

/// What the session says to it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HistoryAnswer {
    /// What the first message is to be instead.
    pub checkpoint: Option<String>,
    /// The summary that was asked for: there is one already, and no model is asked.
    pub summary: Option<String>,
    /// The session's system prompt from this request on, when it changes: after a compaction it says what is current.
    pub prompt: Option<String>,
}

/// A session's word on its history.
pub type HistoryHook = dyn Fn(HistoryAsk) -> Pin<Box<dyn Future<Output = HistoryAnswer> + Send>> + Send + Sync;

fn list(api: Api) -> &'static str {
    if api == Api::Responses { "input" } else { "messages" }
}

/// The bytes a model reads of a value: its names and texts, an image counted as one.
fn read_bytes(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len(),
        Value::Array(items) => items.iter().map(read_bytes).sum(),
        Value::Object(_) if matches!(value.text("type"), Some("image" | "image_url" | "input_image")) => IMAGE_BYTES,
        Value::Object(fields) => fields.iter().filter(|(key, _)| !SEALED.contains(&key.as_str())).map(|(key, field)| key.len() + 4 + read_bytes(field)).sum(),
        _ => 4,
    }
}

/// The text of the conversation's first message, when that is the person's side of it.
fn first_text(body: &Value, api: Api) -> Option<Vec<Step>> {
    let (at, item) = body.list(list(api)).iter().enumerate().find(|(_, item)| !is_system(item))?;
    if item.text("role") != Some("user") {
        return None;
    }
    let mut path = vec![Step::Key(list(api).to_owned()), Step::Index(at), Step::Key("content".to_owned())];
    if !item.at("content").is_string() {
        path.push(Step::Index(item.list("content").iter().position(|part| part.at("text").is_string())?));
        path.push(Step::Key("text".to_owned()));
    }
    Some(path)
}

/// Where a request's checkpoint is, and how long it is without what the engine put after it.
fn checkpoint(body: &mut Value, api: Api) -> Option<(Vec<Step>, usize)> {
    let path = first_text(body, api)?;
    let text = at_path(body, &path)?.as_str()?;
    let end = text.rfind(CHECKPOINT_CLOSES).filter(|_| text.starts_with(CHECKPOINT_OPENS))? + CHECKPOINT_CLOSES.len();
    Some((path, end))
}

fn text_of(item: &Value) -> String {
    match item.at("content") {
        Value::String(text) => text.clone(),
        content => content.as_array().into_iter().flatten().filter_map(|part| part.text("text")).collect::<Vec<_>>().join("\n"),
    }
}

/// Whether a request asks for a summary, and the newest thing it holds before that.
fn summary_of(body: &Value, api: Api) -> Option<Option<Covers>> {
    // What the engine says in between is no part of the conversation.
    let items: Vec<&Value> = body.list(list(api)).iter().filter(|item| !is_system(item)).collect();
    let mut items = items.as_slice();
    let mut take = |starts: &[&str]| {
        let (last, rest) = items.split_last()?;
        let found = last.text("role") == Some("user") && starts.iter().any(|start| text_of(last).starts_with(start));
        found.then(|| items = rest)
    };
    take(&[SUMMARY_NUDGE]);
    take(&SUMMARY_PROMPTS)?;
    let newest = items.last().copied().unwrap_or(&Value::Null);
    let call = match api {
        Api::Chat => newest.text("tool_call_id"),
        Api::Responses => newest.text("call_id").filter(|_| newest.text("type") == Some("function_call_output")),
        Api::Messages => newest.list("content").last().filter(|block| block.text("type") == Some("tool_result")).and_then(|block| block.text("tool_use_id")),
    };
    Some(match call {
        Some(call) => Some(Covers::Call(call.to_owned())),
        None => Some(text_of(newest)).filter(|text| !text.is_empty()).map(Covers::Text),
    })
}

/// Asks the session about a request's history and puts what it starts with in. Gives the rest of the answer back.
pub async fn settle_history(body: &mut Value, api: Api, hook: &HistoryHook) -> HistoryAnswer {
    let found = checkpoint(body, api);
    let summary = summary_of(body, api);
    let ask = HistoryAsk {
        checkpoint: found.as_ref().and_then(|(path, end)| Some(at_path(body, path)?.as_str()?[..*end].to_owned())),
        summary: summary.is_some(),
        covers: summary.flatten(),
        bytes: read_bytes(body),
        reply: ["max_tokens", "max_output_tokens", "max_completion_tokens"].iter().find_map(|key| body.at(key).as_u64()).unwrap_or(0),
    };
    let mut answer = hook(ask).await;
    if let (Some((path, end)), Some(text)) = (found, answer.checkpoint.take())
        && let Some(slot) = at_path(body, &path)
    {
        let rest = slot.as_str().map(|text| text[end..].to_owned()).unwrap_or_default();
        *slot = Value::from(text + &rest);
    }
    answer
}

/// A reply of one text, as the model would stream it in the request's own format. It used nothing.
pub fn said(api: Api, model: &str, text: &str) -> String {
    let events = match api {
        Api::Chat => {
            let chunk = |delta: Value, finish: Value| json!({"id": "summary", "object": "chat.completion.chunk", "created": 0, "model": model, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]});
            vec![chunk(json!({"role": "assistant", "content": text}), Value::Null), chunk(json!({}), json!("stop"))]
        }
        Api::Responses => {
            let part = json!({"type": "output_text", "text": text, "annotations": []});
            let item =
                |status: &str, content: Value| json!({"type": "message", "id": "msg_summary", "role": "assistant", "status": status, "content": content});
            let response = |status: &str, output: Value| json!({"id": "resp_summary", "object": "response", "created_at": 0, "model": model, "status": status, "output": output});
            vec![
                json!({"type": "response.created", "sequence_number": 0, "response": response("in_progress", json!([]))}),
                json!({"type": "response.output_item.added", "sequence_number": 1, "output_index": 0, "item": item("in_progress", json!([]))}),
                json!({"type": "response.output_text.delta", "sequence_number": 2, "item_id": "msg_summary", "output_index": 0, "content_index": 0, "delta": text}),
                json!({"type": "response.output_text.done", "sequence_number": 3, "item_id": "msg_summary", "output_index": 0, "content_index": 0, "text": text}),
                json!({"type": "response.output_item.done", "sequence_number": 4, "output_index": 0, "item": item("completed", json!([part]))}),
                json!({"type": "response.completed", "sequence_number": 5, "response": response("completed", json!([item("completed", json!([part]))]))}),
            ]
        }
        Api::Messages => {
            let nothing = json!({"input_tokens": 0, "output_tokens": 0});
            vec![
                json!({"type": "message_start", "message": {"id": "msg_summary", "type": "message", "role": "assistant", "model": model, "content": [], "stop_reason": null, "stop_sequence": null, "usage": nothing}}),
                json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
                json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}),
                json!({"type": "content_block_stop", "index": 0}),
                json!({"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": null}, "usage": {"output_tokens": 0}}),
                json!({"type": "message_stop"}),
            ]
        }
    };
    let mut body = String::new();
    for event in events {
        if let Some(kind) = event.text("type").filter(|_| api != Api::Chat) {
            body.push_str(&format!("event: {kind}\n"));
        }
        body.push_str(&format!("data: {event}\n\n"));
    }
    if api == Api::Chat {
        body.push_str("data: [DONE]\n\n");
    }
    body
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;

    fn message(summary: &str, recent: &str) -> String {
        format!("{CHECKPOINT_OPENS}{summary}\n</summary>\n\n<recent-context>\n{recent}\n</recent-context>{CHECKPOINT_CLOSES}")
    }

    async fn settle(body: &mut Value, api: Api, answer: HistoryAnswer) -> (HistoryAsk, Option<String>) {
        let asked = Arc::new(Mutex::new(HistoryAsk::default()));
        let told = asked.clone();
        let hook: Arc<HistoryHook> = Arc::new(move |ask| {
            *told.lock().unwrap() = ask;
            let answer = answer.clone();
            Box::pin(async move { answer })
        });
        let said = settle_history(body, api, &*hook).await;
        let ask = asked.lock().unwrap().clone();
        (ask, said.summary)
    }

    #[tokio::test]
    async fn the_start_of_a_compacted_conversation_is_the_sessions_to_say() {
        let old = message("S", "[User]: hi");
        let new = message("S", "more");
        let answer = HistoryAnswer { checkpoint: Some(new.clone()), ..HistoryAnswer::default() };
        let mut chat = json!({"max_tokens": 9, "messages": [{"role": "system", "content": "p"}, {"role": "user", "content": format!("{old}\n<system-update>x</system-update>")}, {"role": "user", "content": "go on"}]});
        let (ask, _) = settle(&mut chat, Api::Chat, answer.clone()).await;
        assert_eq!((ask.checkpoint.as_deref(), ask.summary, ask.reply), (Some(old.as_str()), false, 9));
        assert_eq!(chat["messages"][1]["content"], format!("{new}\n<system-update>x</system-update>"), "what the engine put after it stays");

        let mut responses = json!({"instructions": "p", "input": [{"role": "user", "content": [{"type": "input_text", "text": old}]}]});
        settle(&mut responses, Api::Responses, answer.clone()).await;
        assert_eq!(responses["input"][0]["content"][0]["text"], new);

        // The same words further on are the person's.
        let mut own = json!({"messages": [{"role": "user", "content": "look"}, {"role": "user", "content": old}]});
        let (ask, _) = settle(&mut own, Api::Messages, answer).await;
        assert_eq!((ask.checkpoint, own["messages"][1]["content"].as_str()), (None, Some(old.as_str())));
    }

    #[tokio::test]
    async fn a_summary_request_says_how_far_it_reaches() {
        let prompt = format!("{}\n\nmore", SUMMARY_PROMPTS[0]);
        let covers = |body: Value, api: Api| async move {
            let (ask, _) = settle(&mut body.clone(), api, HistoryAnswer::default()).await;
            ask.summary.then_some(ask.covers)
        };
        let chat = json!({"messages": [{"role": "tool", "tool_call_id": "c1", "content": "out"}, {"role": "user", "content": prompt}, {"role": "user", "content": format!("{SUMMARY_NUDGE} Again.")}]});
        assert_eq!(covers(chat, Api::Chat).await, Some(Some(Covers::Call("c1".into()))));
        let responses = json!({"input": [{"type": "function_call_output", "call_id": "c2", "output": "out"}, {"role": "user", "content": [{"type": "input_text", "text": prompt}]}]});
        assert_eq!(covers(responses, Api::Responses).await, Some(Some(Covers::Call("c2".into()))));
        let messages = json!({"messages": [{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "c3", "content": "out"}]}, {"role": "user", "content": [{"type": "text", "text": prompt}]}]});
        assert_eq!(covers(messages, Api::Messages).await, Some(Some(Covers::Call("c3".into()))));
        let words = json!({"messages": [{"role": "assistant", "content": "Done."}, {"role": "user", "content": prompt}]});
        assert_eq!(covers(words, Api::Chat).await, Some(Some(Covers::Text("Done.".into()))));
        let told = json!({"messages": [{"role": "user", "content": [{"type": "text", "text": "ok"}, {"type": "text", "text": "<system-update>"}]}, {"role": "system", "content": "x"}, {"role": "user", "content": prompt}, {"role": "system", "content": "y"}]});
        assert_eq!(covers(told, Api::Messages).await, Some(Some(Covers::Text("ok\n<system-update>".into()))));
        assert_eq!(covers(json!({"messages": [{"role": "user", "content": "Please summarize"}]}), Api::Chat).await, None);
    }

    #[test]
    fn what_a_model_does_not_read_is_not_counted() {
        let plain = read_bytes(&json!({"content": "words"}));
        assert_eq!(read_bytes(&json!({"content": "words", "encrypted_content": "x".repeat(5000)})), plain);
        assert_eq!(read_bytes(&json!({"type": "image", "data": "x".repeat(90_000)})), IMAGE_BYTES);
    }
}
