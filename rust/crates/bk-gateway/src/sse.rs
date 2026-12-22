use bytes::Bytes;
use futures_util::{StreamExt, stream::BoxStream};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::{DirectEvent, GatewayError, WireApi};

const MAX_EVENT: usize = 2 * 1024 * 1024;

pub(crate) async fn translate(
    mut body: BoxStream<'static, Result<Bytes, GatewayError>>,
    wire: WireApi,
    cancel: CancellationToken,
    sender: mpsc::Sender<Result<DirectEvent, GatewayError>>,
) {
    let mut pending = Vec::new();
    let mut done = false;
    loop {
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                let _ = sender.send(Err(GatewayError::Cancelled)).await;
                return;
            }
            next = body.next() => next,
        };
        let Some(next) = next else { break };
        let chunk = match next {
            Ok(chunk) => chunk,
            Err(error) => {
                let _ = sender.send(Err(error)).await;
                return;
            }
        };
        pending.extend_from_slice(&chunk);
        if pending.len() > MAX_EVENT {
            let _ = sender.send(Err(GatewayError::Message("The model service sent an oversized event.".into()))).await;
            return;
        }
        while let Some((at, length)) = event_boundary(&pending) {
            let event = pending.drain(..at).collect::<Vec<_>>();
            pending.drain(..length);
            match decode_event(&event, wire) {
                Ok(events) => {
                    for event in events {
                        done |= matches!(event, DirectEvent::Done);
                        if sender.send(Ok(event)).await.is_err() {
                            cancel.cancel();
                            return;
                        }
                    }
                }
                Err(error) => {
                    let _ = sender.send(Err(error)).await;
                    return;
                }
            }
        }
    }
    if !pending.iter().all(u8::is_ascii_whitespace) {
        match decode_event(&pending, wire) {
            Ok(events) => {
                for event in events {
                    done |= matches!(event, DirectEvent::Done);
                    if sender.send(Ok(event)).await.is_err() {
                        cancel.cancel();
                        return;
                    }
                }
            }
            Err(error) => {
                let _ = sender.send(Err(error)).await;
                return;
            }
        }
    }
    if !done {
        let _ = sender.send(Ok(DirectEvent::Done)).await;
    }
}

fn event_boundary(bytes: &[u8]) -> Option<(usize, usize)> {
    bytes
        .windows(2)
        .position(|window| window == b"\n\n")
        .map(|at| (at, 2))
        .or_else(|| bytes.windows(4).position(|window| window == b"\r\n\r\n").map(|at| (at, 4)))
}

fn decode_event(bytes: &[u8], wire: WireApi) -> Result<Vec<DirectEvent>, GatewayError> {
    let text = std::str::from_utf8(bytes).map_err(|_| GatewayError::Message("The model service sent an event that was not UTF-8.".into()))?;
    let data = text.lines().filter_map(|line| line.strip_prefix("data:").map(str::trim_start)).collect::<Vec<_>>().join("\n");
    if data.is_empty() {
        return Ok(Vec::new());
    }
    if data.trim() == "[DONE]" {
        return Ok(vec![DirectEvent::Done]);
    }
    let value: Value = serde_json::from_str(&data).map_err(|_| GatewayError::Message("The model service sent an invalid JSON event.".into()))?;
    match wire {
        WireApi::Responses => responses_event(&value),
        WireApi::ChatCompletions => chat_event(&value),
        WireApi::AnthropicMessages => Ok(Vec::new()),
    }
}

fn responses_event(value: &Value) -> Result<Vec<DirectEvent>, GatewayError> {
    let kind = value.get("type").and_then(Value::as_str).unwrap_or_default();
    if matches!(kind, "response.failed" | "response.incomplete") {
        let message = value
            .pointer("/response/error/message")
            .or_else(|| value.pointer("/error/message"))
            .and_then(Value::as_str)
            .unwrap_or("The model service could not complete the reply.");
        return Err(GatewayError::Message(message.into()));
    }
    if kind == "response.output_text.delta" {
        return Ok(value.get("delta").and_then(Value::as_str).map(|text| vec![DirectEvent::Text(text.into())]).unwrap_or_default());
    }
    if matches!(kind, "response.reasoning_text.delta" | "response.reasoning_summary_text.delta" | "response.reasoning.delta") {
        return Ok(value.get("delta").and_then(Value::as_str).map(|text| vec![DirectEvent::Reasoning(text.into())]).unwrap_or_default());
    }
    if kind == "response.completed" {
        let mut events = Vec::new();
        if let Some(usage) = value.pointer("/response/usage") {
            events.push(usage_event(usage));
        }
        events.push(DirectEvent::Done);
        return Ok(events);
    }
    Ok(Vec::new())
}

fn chat_event(value: &Value) -> Result<Vec<DirectEvent>, GatewayError> {
    if let Some(message) = value.pointer("/error/message").and_then(Value::as_str) {
        return Err(GatewayError::Message(message.into()));
    }
    let mut events = Vec::new();
    if let Some(choices) = value.get("choices").and_then(Value::as_array) {
        for choice in choices {
            if let Some(delta) = choice.get("delta") {
                if let Some(text) = delta.get("content").and_then(Value::as_str) {
                    events.push(DirectEvent::Text(text.into()));
                }
                if let Some(text) = delta.get("reasoning_content").or_else(|| delta.get("reasoning")).and_then(Value::as_str) {
                    events.push(DirectEvent::Reasoning(text.into()));
                }
            }
        }
    }
    if let Some(usage) = value.get("usage") {
        events.push(usage_event(usage));
    }
    Ok(events)
}

fn usage_event(usage: &Value) -> DirectEvent {
    let input = integer(usage, &["input_tokens", "prompt_tokens"]);
    let output = integer(usage, &["output_tokens", "completion_tokens"]);
    let cache_read = usage
        .pointer("/input_tokens_details/cached_tokens")
        .or_else(|| usage.pointer("/prompt_tokens_details/cached_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = integer(usage, &["cache_creation_input_tokens"]);
    DirectEvent::Usage { input, output, cache_read, cache_write }
}

fn integer(value: &Value, keys: &[&str]) -> u64 {
    keys.iter().find_map(|key| value.get(*key).and_then(Value::as_u64)).unwrap_or(0)
}
